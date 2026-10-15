#!/usr/bin/env -S node --import tsx
/**
 * The service binary (`npm start`, or the package's `aggregator-service` bin): serve() with this process's
 * environment. See serve.ts for the settings.
 */
import { serve } from "./serve.ts";

serve();
