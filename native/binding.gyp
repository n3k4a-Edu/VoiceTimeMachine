{
  "targets": [
    {
      "target_name": "voice_capture",
      "sources": ["src/voice_capture.cpp"],
      "libraries": ["ole32.lib", "mmdevapi.lib", "avrt.lib"],
      "defines": ["UNICODE", "NOMINMAX", "WIN32_LEAN_AND_MEAN"],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": ["/std:c++20", "/W4"],
          "ExceptionHandling": 1,
          "RuntimeLibrary": 0
        },
        "VCLinkerTool": {
          "GenerateDebugInformation": "false"
        }
      }
    }
  ]
}
