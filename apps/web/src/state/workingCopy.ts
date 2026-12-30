import { createWorkingCopyEnvironmentAtoms } from "@t3tools/client-runtime/state/working-copy";

import { connectionAtomRuntime } from "../connection/runtime";

export const workingCopyEnvironment = createWorkingCopyEnvironmentAtoms(connectionAtomRuntime);
