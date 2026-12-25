// VoiceTimeMachine, records what one Windows process (and its children) plays
// Copyright (c) 2026 N3K4A
// SPDX-License-Identifier: GPL-3.0-or-later
//
// JS API:
//   open(pid)  -> Promise<void>    starts recording, rejects with a readable reason
//   drain()    -> { recording, error, runs: { startMs, samples: Int16Array }[] }
//   close()                        stops recording. What was recorded can still be drained
//
// A run is unbroken 48 kHz mono audio that starts at startMs, on the same clock as Date.now().
// Stretches Windows reports as silent are not returned: they are the gap between two runs.

#define NAPI_VERSION 8
#include <node_api.h>

#include <windows.h>

#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <avrt.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>
#include <wrl/event.h>
#include <wrl/implements.h>

#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Wrappers::Event;

namespace {

constexpr DWORD kRate = 48'000;
constexpr WORD kChannels = 2;
constexpr REFERENCE_TIME kBufferLength = 1'000 * 10'000;  // 1 s, in 100 ns units. A busy computer can leave this thread waiting for a while
constexpr double kMaxClockGapMs = 15;
constexpr size_t kMaxQueuedSamples = kRate * 60;
constexpr DWORD kOpenTimeoutMs = 8'000;
constexpr DWORD kReopenDelayMs = 500;

struct Run {
    double startMs;
    std::vector<int16_t> samples;

    double endMs() const { return startMs + samples.size() * 1000.0 / kRate; }
};

double unixNowMs() {
    FILETIME time;
    GetSystemTimePreciseAsFileTime(&time);
    const uint64_t ticks = (uint64_t{time.dwHighDateTime} << 32) | time.dwLowDateTime;
    constexpr double kMsBetween1601And1970 = 11'644'473'600'000.0;
    return ticks / 10'000.0 - kMsBetween1601And1970;
}

double performanceNowMs() {
    static const double ticksPerMs = [] {
        LARGE_INTEGER frequency;
        QueryPerformanceFrequency(&frequency);
        return frequency.QuadPart / 1000.0;
    }();
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    return now.QuadPart / ticksPerMs;
}

std::string describe(const char* step, HRESULT hr) {
    if (hr == E_NOTIMPL || hr == E_INVALIDARG) return "Recording one app needs Windows 10 version 2004 or newer.";
    char text[128];
    snprintf(text, sizeof text, "%s failed (0x%08lX)", step, static_cast<unsigned long>(hr));
    return text;
}

// Closed by Windows when the audio setup changes, for example when a headset is unplugged. Opening again works
bool canReopen(HRESULT hr) {
    return hr == AUDCLNT_E_DEVICE_INVALIDATED || hr == AUDCLNT_E_RESOURCES_INVALIDATED || hr == AUDCLNT_E_SERVICE_NOT_RUNNING;
}

struct Activation : Microsoft::WRL::RuntimeClass<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>,
                                                 Microsoft::WRL::FtmBase, IActivateAudioInterfaceCompletionHandler> {
    Event done{CreateEventW(nullptr, TRUE, FALSE, nullptr)};

    STDMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation*) override {
        SetEvent(done.Get());
        return S_OK;
    }
};

class Recorder {
public:
    explicit Recorder(DWORD pid) : pid_(pid), thread_([this] { threadMain(); }) {}

    ~Recorder() { stop(); }

    Recorder(const Recorder&) = delete;
    Recorder& operator=(const Recorder&) = delete;

    void stop() {
        SetEvent(stop_.Get());
        if (thread_.joinable()) thread_.join();
    }

    // Blocks until recording runs or could not start
    bool waitUntilOpen() {
        return WaitForSingleObject(opened_.Get(), kOpenTimeoutMs) == WAIT_OBJECT_0 && recording_;
    }

    bool recording() const { return recording_; }

    std::string error() {
        std::lock_guard lock(mutex_);
        return error_;
    }

    std::vector<Run> takeRuns() {
        std::lock_guard lock(mutex_);
        queuedSamples_ = 0;
        continues_ = false;
        return std::exchange(runs_, {});
    }

private:
    void threadMain() {
        const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        DWORD taskIndex = 0;
        const HANDLE priority = AvSetMmThreadCharacteristicsW(L"Audio", &taskIndex);

        const char* step = "";
        HRESULT hr;
        do {
            hr = record(step);
        } while (canReopen(hr) && WaitForSingleObject(stop_.Get(), kReopenDelayMs) == WAIT_TIMEOUT);

        if (FAILED(hr)) {
            std::lock_guard lock(mutex_);
            error_ = describe(step, hr);
        }
        recording_ = false;
        SetEvent(opened_.Get());

        if (priority) AvRevertMmThreadCharacteristics(priority);
        if (SUCCEEDED(com)) CoUninitialize();
    }

    // Returns S_OK once stopped, or why recording ended. `step` names what was being done
    HRESULT record(const char*& step) {
        ComPtr<IAudioClient> client;
        step = "Opening the app's audio";
        HRESULT hr = activate(client);
        if (hr != S_OK) return FAILED(hr) ? hr : S_OK;

        WAVEFORMATEX format{};
        format.wFormatTag = WAVE_FORMAT_PCM;
        format.nChannels = kChannels;
        format.nSamplesPerSec = kRate;
        format.wBitsPerSample = 16;
        format.nBlockAlign = kChannels * sizeof(int16_t);
        format.nAvgBytesPerSec = kRate * format.nBlockAlign;

        step = "Setting up the audio format";
        const DWORD flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
        hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, kBufferLength, 0, &format, nullptr);
        if (FAILED(hr)) return hr;

        Event dataReady(CreateEventW(nullptr, FALSE, FALSE, nullptr));
        hr = client->SetEventHandle(dataReady.Get());
        if (FAILED(hr)) return hr;

        ComPtr<IAudioCaptureClient> capture;
        hr = client->GetService(IID_PPV_ARGS(&capture));
        if (FAILED(hr)) return hr;

        step = "Starting to record";
        hr = client->Start();
        if (FAILED(hr)) return hr;

        recording_ = true;
        SetEvent(opened_.Get());

        step = "Recording";
        const HANDLE wake[] = {stop_.Get(), dataReady.Get()};
        while (SUCCEEDED(hr) && WaitForMultipleObjects(2, wake, FALSE, INFINITE) != WAIT_OBJECT_0) hr = readPackets(capture.Get());
        if (SUCCEEDED(hr)) hr = readPackets(capture.Get());

        client->Stop();
        return hr;
    }

    // S_FALSE when stopped while waiting
    HRESULT activate(ComPtr<IAudioClient>& client) {
        AUDIOCLIENT_ACTIVATION_PARAMS params{};
        params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
        params.ProcessLoopbackParams.TargetProcessId = pid_;
        params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

        PROPVARIANT blob{};
        blob.vt = VT_BLOB;
        blob.blob.cbSize = sizeof params;
        blob.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

        const auto activation = Microsoft::WRL::Make<Activation>();
        ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
        HRESULT hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &blob, activation.Get(), &operation);
        if (FAILED(hr)) return hr;

        const HANDLE wake[] = {stop_.Get(), activation->done.Get()};
        switch (WaitForMultipleObjects(2, wake, FALSE, kOpenTimeoutMs)) {
            case WAIT_OBJECT_0: return S_FALSE;
            case WAIT_OBJECT_0 + 1: break;
            default: return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
        }

        HRESULT result = E_FAIL;
        ComPtr<IUnknown> unknown;
        hr = operation->GetActivateResult(&result, &unknown);
        if (FAILED(hr)) return hr;
        if (FAILED(result)) return result;
        return unknown.As(&client);
    }

    HRESULT readPackets(IAudioCaptureClient* capture) {
        for (;;) {
            UINT32 waiting = 0;
            HRESULT hr = capture->GetNextPacketSize(&waiting);
            if (FAILED(hr) || waiting == 0) return hr;

            BYTE* data = nullptr;
            UINT32 frames = 0;
            DWORD flags = 0;
            UINT64 position = 0;  // performance counter time of the first frame, in 100 ns units
            hr = capture->GetBuffer(&data, &frames, &flags, nullptr, &position);
            if (FAILED(hr)) return hr;

            if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
                std::lock_guard lock(mutex_);
                continues_ = false;
            } else {
                const bool hasPosition = position != 0 && !(flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR);
                const double ageMs = hasPosition ? performanceNowMs() - position / 10'000.0 : frames * 1000.0 / kRate;
                store(reinterpret_cast<const int16_t*>(data), frames, unixNowMs() - ageMs);
            }

            hr = capture->ReleaseBuffer(frames);
            if (FAILED(hr)) return hr;
        }
    }

    void store(const int16_t* stereo, UINT32 frames, double startMs) {
        std::lock_guard lock(mutex_);
        // Nobody drains while the app hangs. Dropping keeps memory bounded until it is back
        if (queuedSamples_ + frames > kMaxQueuedSamples) {
            continues_ = false;
            return;
        }

        if (!continues_ || std::abs(startMs - runs_.back().endMs()) > kMaxClockGapMs) runs_.push_back({startMs, {}});
        continues_ = true;

        auto& samples = runs_.back().samples;
        for (UINT32 i = 0; i < frames; i++) samples.push_back(static_cast<int16_t>((stereo[i * 2] + stereo[i * 2 + 1]) / 2));
        queuedSamples_ += frames;
    }

    const DWORD pid_;
    Event stop_{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    Event opened_{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    std::atomic<bool> recording_ = false;

    std::mutex mutex_;
    std::string error_;
    std::vector<Run> runs_;
    size_t queuedSamples_ = 0;
    bool continues_ = false;  // the next packet may belong to the last run

    std::thread thread_;  // last, so everything it uses exists before it starts
};

using RecorderSlot = std::shared_ptr<Recorder>;

RecorderSlot& slotOf(napi_env env) {
    void* data = nullptr;
    napi_get_instance_data(env, &data);
    return *static_cast<RecorderSlot*>(data);
}

napi_value toString(napi_env env, const std::string& text) {
    napi_value value;
    napi_create_string_utf8(env, text.c_str(), text.size(), &value);
    return value;
}

struct OpenRequest {
    RecorderSlot recorder;
    napi_deferred deferred = nullptr;
    napi_async_work work = nullptr;
    bool ok = false;
};

napi_value open(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value argument;
    napi_get_cb_info(env, info, &count, &argument, nullptr, nullptr);
    uint32_t pid = 0;
    if (count < 1 || napi_get_value_uint32(env, argument, &pid) != napi_ok || pid == 0) {
        napi_throw_type_error(env, nullptr, "open needs a process id");
        return nullptr;
    }

    auto& slot = slotOf(env);
    slot.reset();
    slot = std::make_shared<Recorder>(pid);

    auto* request = new OpenRequest{slot};
    napi_value promise;
    napi_create_promise(env, &request->deferred, &promise);
    napi_create_async_work(
        env, nullptr, toString(env, "voice_capture.open"),
        [](napi_env, void* data) {
            auto* request = static_cast<OpenRequest*>(data);
            request->ok = request->recorder->waitUntilOpen();
        },
        [](napi_env env, napi_status, void* data) {
            const std::unique_ptr<OpenRequest> request(static_cast<OpenRequest*>(data));
            napi_value value;
            if (request->ok) {
                napi_get_undefined(env, &value);
                napi_resolve_deferred(env, request->deferred, value);
            } else {
                std::string reason = request->recorder->error();
                if (reason.empty()) reason = "Recording was stopped before it started.";
                napi_create_error(env, nullptr, toString(env, reason), &value);
                napi_reject_deferred(env, request->deferred, value);
            }
            napi_delete_async_work(env, request->work);
        },
        request, &request->work);
    napi_queue_async_work(env, request->work);
    return promise;
}

napi_value drain(napi_env env, napi_callback_info) {
    const auto& recorder = slotOf(env);
    const auto runs = recorder ? recorder->takeRuns() : std::vector<Run>{};
    const std::string error = recorder ? recorder->error() : "";

    napi_value result, recording, reason, list;
    napi_create_object(env, &result);
    napi_get_boolean(env, recorder && recorder->recording(), &recording);
    if (error.empty()) napi_get_null(env, &reason);
    else reason = toString(env, error);
    napi_create_array_with_length(env, runs.size(), &list);

    for (uint32_t i = 0; i < runs.size(); i++) {
        const auto& run = runs[i];
        napi_value entry, startMs, buffer, samples;
        void* memory = nullptr;
        napi_create_object(env, &entry);
        napi_create_double(env, run.startMs, &startMs);
        napi_create_arraybuffer(env, run.samples.size() * sizeof(int16_t), &memory, &buffer);
        memcpy(memory, run.samples.data(), run.samples.size() * sizeof(int16_t));
        napi_create_typedarray(env, napi_int16_array, run.samples.size(), buffer, 0, &samples);
        napi_set_named_property(env, entry, "startMs", startMs);
        napi_set_named_property(env, entry, "samples", samples);
        napi_set_element(env, list, i, entry);
    }

    napi_set_named_property(env, result, "recording", recording);
    napi_set_named_property(env, result, "error", reason);
    napi_set_named_property(env, result, "runs", list);
    return result;
}

napi_value close(napi_env env, napi_callback_info) {
    if (const auto& recorder = slotOf(env)) recorder->stop();
    return nullptr;
}

}  // namespace

NAPI_MODULE_INIT() {
    napi_set_instance_data(env, new RecorderSlot, [](napi_env, void* data, void*) { delete static_cast<RecorderSlot*>(data); }, nullptr);

    const napi_property_descriptor functions[] = {
        {"open", nullptr, open, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
        {"drain", nullptr, drain, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
        {"close", nullptr, close, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
    };
    napi_define_properties(env, exports, std::size(functions), functions);
    return exports;
}
