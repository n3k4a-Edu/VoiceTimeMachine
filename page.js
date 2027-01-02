const $ = id => document.getElementById(id);
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const ENGLISH = { back: "Rewinding", playing: "Playing", copied: "Copied" };
for (const e of document.querySelectorAll("[data-t]")) ENGLISH[e.dataset.t] ??= e.textContent;
for (const e of document.querySelectorAll("[data-h]")) ENGLISH[e.dataset.h] = e.innerHTML;
ENGLISH.scrub = $("scrub").ariaLabel;

let lang = "en";
const word = key => (lang === "ar" ? ARABIC : ENGLISH)[key];

// ---- The call at the top ----
const LENGTH = 40;
const NAMES = ["Milo", "Juno", "Nova", "Otis"];
// Parts where each of them talks, in seconds. The same words as in CALL, and some between
const TALKS = [[[2.6, 5.4], [8, 9.4], [25.6, 27.8], [33.4, 35]], [[6.2, 7.4], [10.6, 14.6], [29.6, 32.8]], [[16.6, 19.4], [35.6, 38.6]], [[4.6, 6], [19.8, 21], [22.6, 25.2], [34.2, 36.4]]];
const wave = $("wave"), pen = wave.getContext("2d"), tape = $("tape"), said = $("said"), scrub = $("scrub"), lanes = [...document.querySelectorAll(".lanes li")];
let now = 0, size = [0, 0], held = 0, inView = true, last = 0;

const loud = (who, t) => {
    const part = TALKS[who].find(([from, to]) => t >= from && t <= to);
    if (!part) return .05;
    const edge = Math.min(1, (t - part[0]) * 4, (part[1] - t) * 4);
    return .12 + edge * (.35 + .5 * Math.abs(Math.sin(t * 7.3 + who) * Math.cos(t * 3.1 + who * 2)));
};

function draw() {
    const [w, h] = size, lane = h / 4, step = w < 600 ? 6 : 8;
    pen.clearRect(0, 0, w, h);
    for (let who = 0; who < 4; who++) {
        for (let x = 0; x < w; x += step) {
            const t = x / w * LENGTH, tall = loud(who, t) * lane * .9;
            const near = Math.max(0, 1 - Math.abs(t - now) / 1.6);
            pen.fillStyle = t > now ? "#ffffff24" : near > 0 && tall > lane * .12 ? "#ff5a36" : "#fff6eeb0";
            pen.beginPath();
            pen.roundRect(x, lane * (who + .5) - tall / 2, step - 3, tall, 2);
            pen.fill();
        }
    }
    const x = now / LENGTH * w;
    $("head").style.transform = `translateX(${x}px)`;
    $("clock").textContent = `0:${String(Math.floor(now)).padStart(2, "0")}`;
    lanes.forEach((li, who) => li.classList.toggle("on", TALKS[who].some(([from, to]) => now >= from && now <= to)));
    const line = CALL[lang].find(([from]) => now >= from && now < from + 4.2);
    said.classList.toggle("on", !!line);
    if (line) {
        if (said.lastChild.textContent !== line[2]) {
            said.firstChild.textContent = line[1];
            said.lastChild.textContent = line[2];
        }
        said.style.transform = `translateX(${Math.max(0, Math.min(x - 30, w - said.offsetWidth - 14))}px)`;
    }
}

function state(name) {
    if (tape.dataset.state === name) return;
    tape.dataset.state = name;
    $("state").textContent = word(name);
}

// It records, somebody denies it, and the tape goes back to where it was said
const STORY = [
    { to: 33.6, speed: 7, as: "recording" },
    { wait: 1300 },
    { to: 10.8, speed: -24, as: "back" },
    { to: 15.4, speed: 1.5, as: "playing" },
    { wait: 900 },
    { to: 33.6, speed: 4, as: "playing" },
    { wait: 1800 },
    { to: 10.8, speed: -24, as: "back" }
];
let part = 0, since = 0;
function frame(time) {
    const passed = Math.min(50, time - last);
    last = time;
    if (inView && !document.hidden && time > held) {
        const at = STORY[part];
        let over;
        if (at.wait) over = (since += passed) > at.wait;
        else {
            state(at.as);
            now += at.speed * passed / 1000;
            over = at.speed > 0 ? now >= at.to : now <= at.to;
            if (over) now = at.to;
            scrub.value = now;
            draw();
        }
        // The first two parts are the recording, and come once
        if (over) { since = 0; part = part + 1 < STORY.length ? part + 1 : 3; }
    }
    requestAnimationFrame(frame);
}
scrub.oninput = () => {
    state(scrub.value < now ? "back" : "playing");
    now = Number(scrub.value);
    held = performance.now() + 4000;
    since = 0;
    part = now < 33 ? 5 : 7;
    draw();
};
new ResizeObserver(() => {
    const dots = Math.min(2, devicePixelRatio);
    size = [wave.clientWidth, wave.clientHeight];
    wave.width = size[0] * dots;
    wave.height = size[1] * dots;
    pen.setTransform(dots, 0, 0, dots, 0, 0);
    draw();
}).observe(wave);
new IntersectionObserver(([e]) => inView = e.isIntersecting).observe(tape);

// ---- What comes into view ----
const shown = new IntersectionObserver(all => {
    for (const e of all) if (e.isIntersecting) {
        e.target.classList.add("in");
        shown.unobserve(e.target);
        if (e.target.id === "size") count();
    }
}, { rootMargin: "0px 0px -12% 0px" });
document.querySelectorAll(".rise").forEach(e => shown.observe(e));

function count() {
    if (calm.matches) return;
    const start = performance.now() + 250;
    (function next(time) {
        const done = Math.min(1, Math.max(0, (time - start) / 1400)), eased = 1 - (1 - done) ** 4;
        $("mb").textContent = Math.round(346 + (27 - 346) * eased);
        if (done < 1) requestAnimationFrame(next);
    })(start);
}

document.querySelector(".hours").append(...Array.from({ length: 24 }, (_, n) => {
    const hour = document.createElement("i");
    hour.style.setProperty("--n", n);
    return hour;
}));

// ---- The tour: each step brings its part of the picture close ----
const steps = [...document.querySelectorAll(".steps li")], shots = [...document.querySelectorAll(".screen img")];
function visit(step) {
    const { shot, x, y, z } = step.dataset;
    steps.forEach(s => s.classList.toggle("on", s === step));
    for (const img of shots) {
        img.classList.toggle("on", img.dataset.shot === shot);
        if (img.dataset.shot !== shot) continue;
        // No edge of the picture may come into the frame
        const move = at => Math.max(1 - z, Math.min(0, .5 - at * z)) * 100;
        img.style.transformOrigin = "0 0";
        img.style.transform = `translate(${move(x)}%, ${move(y)}%) scale(${z})`;
    }
}
const small = matchMedia("(max-width: 760px)");
let tour;
function watchSteps() {
    tour?.disconnect();
    tour = new IntersectionObserver(all => all.forEach(e => e.isIntersecting && visit(e.target)), { rootMargin: small.matches ? "-68% 0px -31% 0px" : "-50% 0px -49% 0px" });
    steps.forEach(s => tour.observe(s));
}
visit(steps[0]);
watchSteps();
small.onchange = watchSteps;

// ---- Shortcuts ----
const press = (button, down) => button.classList.toggle("down", down);
for (const b of document.querySelectorAll(".combos button")) {
    b.onclick = () => { press(b, true); setTimeout(press, 420, b, false); };
    addEventListener("keydown", e => e.ctrlKey && e.altKey && e.shiftKey && e.code === `Key${b.dataset.key}` && press(b, true));
    addEventListener("keyup", () => press(b, false));
}

// ---- Install ----
const tabs = [$("tab-easy"), $("tab-own")];
function open(tab) {
    for (const t of tabs) {
        t.ariaSelected = String(t === tab);
        t.tabIndex = t === tab ? 0 : -1;
        $(t.getAttribute("aria-controls")).hidden = t !== tab;
    }
}
for (const t of tabs) {
    t.onclick = () => open(t);
    t.onkeydown = e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const other = tabs.find(o => o !== t);
        open(other);
        other.focus();
    };
}
$("copy").onclick = async () => {
    await navigator.clipboard.writeText($("code").textContent);
    $("copy").textContent = word("copied");
    setTimeout(() => $("copy").textContent = word("copy"), 1600);
};

// ---- Language and film ----
const video = $("video");
function speak(to) {
    lang = to;
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
    for (const e of document.querySelectorAll("[data-t]")) e.textContent = word(e.dataset.t);
    for (const e of document.querySelectorAll("[data-h]")) e.innerHTML = word(e.dataset.h);
    scrub.ariaLabel = word("scrub");
    said.dir = document.documentElement.dir;
    for (const b of document.querySelectorAll("[data-lang]")) b.ariaPressed = String(b.dataset.lang === lang);
    $("state").textContent = word(tape.dataset.state ?? "recording");
    video.poster = `cover-${lang}.jpg`;
    video.src = `VoiceTimeMachine-${lang}.mp4`;
    draw();
}
function film() {
    $("film").scrollIntoView();
    // Browsers may refuse sound without a click on this page; the cover and the play button stay then
    video.play().catch(() => { });
}
for (const b of document.querySelectorAll("[data-lang]")) b.onclick = () => { localStorage.setItem("lang", b.dataset.lang); speak(b.dataset.lang); };
$("watch").onclick = film;

// The links in the guides end in #ar or #en and mean the film
const asked = ["#ar", "#en"].includes(location.hash) && location.hash.slice(1);
speak(asked || localStorage.getItem("lang") || (navigator.language.startsWith("ar") ? "ar" : "en"));
if (asked) film();

if (calm.matches) { now = 11.5; scrub.value = now; state("playing"); draw(); }
else requestAnimationFrame(time => { last = time; frame(time); });
