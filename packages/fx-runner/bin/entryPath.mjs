// CWE-426, at the root. This is the FIRST import of bin/fx-runner.mjs: ES modules run their imports in order, depth first, so this body runs before the body of
// every module imported after it (and before the entry's own statements). Any module that looks at the search path when it is loaded would otherwise keep the raw value.
// test/sandbox/entryPathOrder.test.ts checks the import order, that no module in the graph reads the environment at load time, and the order inside a bundle.
// The process's own search path loses every folder another account can write to (or that sits under one), so each child this program starts by name (git, ssh, bash, ps, a
// package manager) inherits only trusted folders, whichever code builds its environment. The per-child filters under src/ stay as a second layer. A missing PATH stays missing; one that ends up empty is removed.
import { filterProcessPath, realUserTrust } from "../src/sandbox/userOwnedTools.js";

const entryPath = { PATH: process.env.PATH };
filterProcessPath(entryPath, realUserTrust());
if (entryPath.PATH === undefined) delete process.env.PATH;
else process.env.PATH = entryPath.PATH;
