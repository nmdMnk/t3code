import { disableOfficialTelemetry } from "../../../packages/shared/src/forkIdentity.ts";

disableOfficialTelemetry(process.env);
require("./compileCache.cjs");
require("./main.cjs");
