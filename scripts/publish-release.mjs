// 用法：$env:GH_TOKEN = "ghp_xxx"; node scripts/publish-release.mjs [--tag v1.3.2-beta.1] [--notes <file>]
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const repo = argOf("--repo", "EternalNight996/autokill-purge");
const tag = argOf("--tag", "v1.3.2-beta.1");
const notesPath = argOf("--notes", "E:/Desktop/验证/autokill-purge/release-notes-v1.3.2-beta.1.md");
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
if (!token) { console.error("缺少 GH_TOKEN：先设置环境变量再运行（不要写进文件）"); process.exit(2); }
const body = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, "utf8") : "";
const H = { authorization: "Bearer " + token, "user-agent": "akp-release", accept: "application/vnd.github+json" };
const api = "https://api.github.com/repos/" + repo;
const rel = await fetch(api + "/releases", {
  method: "POST", headers: { ...H, "content-type": "application/json" },
  body: JSON.stringify({ tag_name: tag, name: tag + "（测试版）", body, prerelease: true, draft: false, generate_release_notes: false }),
});
const j = await rel.json();
if (!rel.ok) { console.error("创建失败", rel.status, JSON.stringify(j).slice(0, 300)); process.exit(1); }
console.log("release created:", j.html_url, "id=" + j.id);
const assets = [
  "E:/Desktop/验证/autokill-purge/autokill-purge-1.3.2-验证包.zip",
  "E:/Desktop/验证/autokill-purge/1.3.2/安装包/autokill-purge-desktop.exe",
];
for (const file of assets) {
  if (!fs.existsSync(file)) { console.log("skip missing:", file); continue; }
  const name = path.basename(file);
  const buf = fs.readFileSync(file);
  const up = await fetch("https://uploads.github.com/repos/" + repo + "/releases/" + j.id + "/assets?name=" + encodeURIComponent(name), {
    method: "POST", headers: { ...H, "content-type": "application/octet-stream" }, body: buf,
  });
  const uj = await up.json().catch(() => ({}));
  console.log(up.ok ? "uploaded: " + name + " (" + (buf.length / 1048576).toFixed(1) + " MB)" : "upload failed: " + name + " " + up.status + " " + JSON.stringify(uj).slice(0, 200));
}