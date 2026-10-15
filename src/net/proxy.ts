import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

/**
 * Route Node's fetch through HTTP(S)_PROXY when set, honouring NO_PROXY.
 * Node 22's built-in fetch ignores proxy variables, and the strategy host has no direct egress to the aggregators.
 * Call once at process start, before any network request.
 */
export function installProxyFromEnv(): boolean {
  const { HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy } = process.env;
  if (!(HTTPS_PROXY || https_proxy || HTTP_PROXY || http_proxy)) return false;
  setGlobalDispatcher(new EnvHttpProxyAgent());
  return true;
}
