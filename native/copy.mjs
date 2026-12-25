import { copyFileSync } from "fs";

copyFileSync(new URL("build/Release/voice_capture.node", import.meta.url), new URL("../voice_capture.node", import.meta.url));
