#!/usr/bin/env node
// The package's `aggregator-service` bin: src/server/main.ts under tsx, which is resolved from this package (one of
// its dependencies), not from the working directory, so the bin starts from anywhere (npx, a unit without
// WorkingDirectory).
import { register } from "tsx/esm/api";

register();
await import("../src/server/main.ts");
