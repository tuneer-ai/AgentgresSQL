// Loaded with node --import by the benchmarks' executor processes: behind an HTTPS proxy (HTTPS_PROXY
// set, as in a sandbox), send fetch through it.
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
if (process.env.HTTPS_PROXY || process.env.https_proxy) setGlobalDispatcher(new EnvHttpProxyAgent());
