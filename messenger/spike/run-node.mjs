// Usage: node run-node.mjs <ciphersuite-name> [groupSize]
import * as mls from "ts-mls";
import { runSpike } from "./mls-flows.mjs";

const [, , cs = "MLS_256_XWING_CHACHA20POLY1305_SHA256_Ed25519", n = "50"] = process.argv;
const result = await runSpike(mls, cs, Number(n));
console.log(JSON.stringify({ runtime: `node ${process.version}`, ...result }, null, 2));
process.exit(result.allPassed ? 0 : 1);
