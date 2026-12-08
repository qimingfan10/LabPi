// 构建期把 instrument-proxy.ts 的 sha256 写成常量模块：部署形态是 coding-agent 的打包
// chunk，运行时读不到源码文件，身份文件里的 source_sha256 因此来自构建期嵌入。
// 每次构建重算，常量文件随源码哈希变化而更新。
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "..", "src", "instrument-proxy.ts");
const sha256 = createHash("sha256").update(readFileSync(source)).digest("hex");
const target = join(here, "..", "src", "proxy-build-info.ts");
const body = `// 由 scripts/embed-proxy-hash.mjs 在构建期生成，勿手工编辑\nexport const PROXY_SOURCE_SHA256 = "${sha256}";\n`;
const current = (() => {
	try {
		return readFileSync(target, "utf-8");
	} catch {
		return "";
	}
})();
if (current !== body) writeFileSync(target, body, "utf-8");
console.log(`proxy-build-info: instrument-proxy.ts ${sha256.slice(0, 12)}…`);
