// Imported first by index.ts, so `DEPLOYMENT_MODE=K8` reads as `Web` before
// any module reads the mode, and the warnings come once at start-up.
import { applyLegacyEnv } from "./legacy-env"

applyLegacyEnv()
