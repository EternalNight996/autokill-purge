// 发布脚本的离线自测：只读/临时目录 + 子进程 --dry-run + 仅 127.0.0.1 的假 GitHub HTTP 服务。
// 网络用例把 apiBase/uploadBase 注入到本机 mock，并用 fetch 守卫拒绝任何非回环地址；不联网、不发布、不接触任何真实凭据。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { parseTag, defaultTitle, parseArgs, buildPlan, formatPlan, readPackageVersion, publish, PublishError, DEFAULT_REPO, UsageError } from "../scripts/publish-release.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SCRIPT = path.join(ROOT, "scripts", "publish-release.mjs");
const FAKE = "ghp_FAKE_OFFLINE_SELF_TEST_VALUE_NEVER_REAL";
let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log("PASS " + name); }
  catch (e) { fail++; console.error("FAIL " + name + " — " + (e && e.message ? e.message : String(e))); }
}
function sha(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

test("semver: v1.3.2 是正式版", () => {
  const v = parseTag("v1.3.2");
  assert.ok(v);
  assert.equal(v.version, "1.3.2");
  assert.equal(v.prerelease, false);
  assert.equal(v.prereleaseId, null);
  assert.equal(v.build, null);
});
test("semver: v1.3.2-beta.1 是预发布", () => {
  const v = parseTag("v1.3.2-beta.1");
  assert.ok(v);
  assert.equal(v.version, "1.3.2");
  assert.equal(v.prerelease, true);
  assert.equal(v.prereleaseId, "beta.1");
});
test("semver: rc/alpha/数字标识均是预发布", () => {
  for (const tag of ["v1.3.2-rc.1", "v1.3.2-alpha", "v1.3.2-0", "1.3.2-beta.1"]) {
    const v = parseTag(tag);
    assert.ok(v, tag);
    assert.equal(v.prerelease, true, tag);
  }
});
test("semver: +build 不改变正式版", () => {
  const stable = parseTag("v1.3.2+sha.deadbeef");
  assert.ok(stable);
  assert.equal(stable.prerelease, false);
  assert.equal(stable.build, "sha.deadbeef");
  const pre = parseTag("v1.3.2-rc.1+exp.sha");
  assert.ok(pre);
  assert.equal(pre.prerelease, true);
  assert.equal(pre.prereleaseId, "rc.1");
  assert.equal(pre.build, "exp.sha");
});
test("semver: 非法标签被拒绝", () => {
  for (const tag of ["", "v1.3", "v1.3.2.4", "v01.3.2", "v1.03.2", "v1.3.02", "v1.3.2-", "v1.3.2+", "v1.3.2-01", "release-1.3.2", "v1.3.2-beta..1", null, undefined]) {
    assert.equal(parseTag(tag), null, String(tag));
  }
});
test("标题默认值：正式版 / 预发布", () => {
  assert.equal(defaultTitle("v1.3.2"), "v1.3.2（正式版）");
  assert.equal(defaultTitle("v1.3.2+build.5"), "v1.3.2+build.5（正式版）");
  assert.equal(defaultTitle("v1.3.2-beta.1"), "v1.3.2-beta.1（预发布）");
  assert.throws(() => defaultTitle("nope"), UsageError);
});
test("参数默认值由 package.json 与 semver 推导，仓库默认沿用原脚本", () => {
  const pkgVersion = readPackageVersion();
  const o = parseArgs(["--asset", "dummy.exe"]);
  assert.equal(o.tag, "v" + pkgVersion);
  assert.equal(o.title, defaultTitle("v" + pkgVersion));
  assert.equal(o.release.prerelease, pkgVersion.includes("-"));
  assert.equal(o.notes, null);
  assert.equal(o.repo, DEFAULT_REPO);
  assert.equal(o.dryRun, false);
  assert.deepEqual(o.assets, ["dummy.exe"]);
});
test("参数：--tag/--notes/--title/--assets 均可传入，且 --assets 支持多个/逗号/重复", () => {
  const o = parseArgs(["--tag", "v1.4.0-beta.2", "--notes", "notes.md", "--title", "自定义标题", "--repo", "foo/bar", "--target", "abc123", "--assets", "a.exe", "b.zip,c.tgz", "--asset", "d.txt", "--assets=e.json", "--dry-run"]);
  assert.equal(o.tag, "v1.4.0-beta.2");
  assert.equal(o.notes, "notes.md");
  assert.equal(o.title, "自定义标题");
  assert.equal(o.repo, "foo/bar");
  assert.equal(o.target, "abc123");
  assert.equal(o.release.prerelease, true);
  assert.equal(o.dryRun, true);
  assert.deepEqual(o.assets, ["a.exe", "b.zip", "c.tgz", "d.txt", "e.json"]);
});
test("参数：正式 tag 显式传 title/notes 不改变 prerelease=false", () => {
  const o = parseArgs(["--tag=v1.9.0", "--notes=N.md", "--title=发布 v1.9.0", "--assets=a.exe,b.exe"]);
  assert.equal(o.release.prerelease, false);
  assert.equal(o.title, "发布 v1.9.0");
  assert.deepEqual(o.assets, ["a.exe", "b.exe"]);
});
test("参数：缺失/未知/非法值给出 UsageError", () => {
  assert.throws(() => parseArgs([]), UsageError);
  assert.throws(() => parseArgs(["--tag"]), UsageError);
  assert.throws(() => parseArgs(["--tag", "v1.3.2"]), UsageError); // 没有资产
  assert.throws(() => parseArgs(["--assets", "--tag", "v1.3.2"]), UsageError);
  assert.throws(() => parseArgs(["--tag", "v1.3"]), UsageError);
  assert.throws(() => parseArgs(["--repo", "bad repo", "--asset", "x"]), UsageError);
  assert.throws(() => parseArgs(["--wat"]), UsageError);
  assert.throws(() => parseArgs(["positional"]), UsageError);
  assert.throws(() => parseArgs(["--dry-run=1", "--asset", "x"]), UsageError);
  assert.throws(() => parseArgs(["--title=", "--asset", "x"]), UsageError);
  assert.throws(() => parseArgs(["--asset", "--assets"]), UsageError);
});
test("plan：本地预检计算真实大小/摘要、剥离说明 BOM、不改文件", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akp-publish-test-"));
  try {
    const note = tmp + path.sep + "note.md";
    const bin = tmp + path.sep + "asset.bin";
    fs.writeFileSync(note, Buffer.from([0xEF, 0xBB, 0xBF, ...Buffer.from("正式说明\n", "utf8")]));
    const bytes = Buffer.from("fake-binary-payload-0123456789");
    fs.writeFileSync(bin, bytes);
    const o = parseArgs(["--tag", "v9.9.9", "--notes", note, "--assets", bin]);
    const plan = buildPlan(o);
    assert.equal(plan.prerelease, false);
    assert.equal(plan.name, "v9.9.9（正式版）");
    assert.equal(plan.body, "正式说明\n");
    assert.equal(plan.notes.bytes, fs.statSync(note).size);
    assert.equal(plan.assets.length, 1);
    assert.equal(plan.assets[0].name, "asset.bin");
    assert.equal(plan.assets[0].size, bytes.length);
    assert.equal(plan.assets[0].sha256, sha(bytes));
    assert.equal(plan.assets[0].path, path.resolve(bin));
    assert.equal(plan.target, null);
    const shown = formatPlan(plan);
    assert.match(shown, /prerelease: false/);
    assert.match(shown, /tag: v9\.9\.9/);
    assert.match(shown, new RegExp(sha(bytes)));
    assert.equal(fs.statSync(note).size, 3 + Buffer.byteLength("正式说明\n"));
    assert.deepEqual(fs.readFileSync(bin), bytes);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
test("plan：不存在/目录/空资产/重复基名/缺说明均在预检拒绝", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akp-publish-test-"));
  try {
    const note = path.join(tmp, "note.md");
    fs.writeFileSync(note, "说明");
    const empty = path.join(tmp, "empty.bin");
    fs.writeFileSync(empty, "");
    const dir = path.join(tmp, "adir");
    fs.mkdirSync(dir);
    const sub = path.join(tmp, "sub");
    fs.mkdirSync(sub);
    const a = path.join(tmp, "same.bin");
    const b = path.join(sub, "same.bin");
    fs.writeFileSync(a, "A");
    fs.writeFileSync(b, "B");
    const mk = (extra, notes = note) => buildPlan(parseArgs(["--tag", "v9.9.9", "--notes", notes, ...extra]));
    assert.throws(() => mk(["--assets", path.join(tmp, "absent.bin")]), /资产不存在/);
    assert.throws(() => mk(["--assets", empty]), /空文件/);
    assert.throws(() => mk(["--assets", dir]), /不是文件/);
    assert.throws(() => mk(["--assets", a, b]), /文件名重复/);
    assert.throws(() => mk(["--assets", a], path.join(tmp, "absent.md")), /说明文件不存在/);
    assert.throws(() => mk(["--assets", a], sub), /不是文件/);
    const blank = path.join(tmp, "blank.md");
    fs.writeFileSync(blank, "  \n\t");
    assert.throws(() => mk(["--assets", a], blank), /说明文件为空/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
function cli(args, extraEnv = {}) {
  const env = Object.assign({}, process.env, { GH_TOKEN: "", GITHUB_TOKEN: "" }, extraEnv);
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 15000 });
}
test("CLI --dry-run：正式版计划、零网络、不回显假 token", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akp-publish-test-"));
  try {
    const note = path.join(tmp, "note.md");
    const bin = path.join(tmp, "demo payload.bin");
    fs.writeFileSync(note, "## 正式说明\n");
    fs.writeFileSync(bin, Buffer.from("payload"));
    const r = cli(["--tag", "v1.3.2", "--notes", note, "--title", "v1.3.2（正式版）", "--assets", bin, "--dry-run"], { GH_TOKEN: FAKE });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[dry-run\]/);
    assert.match(r.stdout, /tag: v1\.3\.2\r?\n/);
    assert.match(r.stdout, /title: v1\.3\.2（正式版）/);
    assert.match(r.stdout, /prerelease: false/);
    assert.match(r.stdout, /demo payload\.bin/);
    assert.ok(!r.stdout.includes(FAKE) && !r.stderr.includes(FAKE));
    assert.ok(!r.stdout.includes("ghp_"));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
test("CLI 默认 tag/notes/title：正式仓库说明存在时自动推导，预发布推导为 true", () => {
  const finalNotes = path.join(ROOT, "docs", "releases", "v1.3.2.md");
  const preNotes = path.join(ROOT, "docs", "releases", "v1.3.2-beta.1.md");
  if (!fs.existsSync(finalNotes)) { console.log("  (跳过默认正式说明检查：正式说明尚未落库)"); return; }
  const r = cli(["--assets", path.join(ROOT, "package.json"), "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tag: v1\.3\.2\r?\n/);
  assert.match(r.stdout, /title: v1\.3\.2（正式版）/);
  assert.match(r.stdout, /prerelease: false/);
  assert.ok(r.stdout.includes(path.join("docs", "releases", "v1.3.2.md")));
  if (fs.existsSync(preNotes)) {
    const p = cli(["--tag", "v1.3.2-beta.1", "--assets", path.join(ROOT, "package.json"), "--dry-run"]);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /title: v1\.3\.2-beta\.1（预发布）/);
    assert.match(p.stdout, /prerelease: true/);
  }
});
test("CLI 缺少 token → exit 2 且不联网；缺资产 → exit 2", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "akp-publish-test-"));
  try {
    const note = path.join(tmp, "note.md");
    const bin = path.join(tmp, "demo.bin");
    fs.writeFileSync(note, "说明");
    fs.writeFileSync(bin, "payload");
    const r = cli(["--tag", "v1.3.2", "--notes", note, "--assets", bin]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /缺少 GH_TOKEN/);
    assert.ok(!r.stdout.includes("release created") && !r.stdout.includes("release exists"));
    const m = cli(["--tag", "v1.3.2", "--notes", note, "--assets", path.join(tmp, "missing-xyz.bin")], { GH_TOKEN: FAKE });
    assert.equal(m.status, 2, m.stderr);
    assert.match(m.stderr, /资产不存在/);
    assert.ok(!m.stderr.includes(FAKE) && !m.stdout.includes(FAKE));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ───────────────────────── 本机 mock 的 HTTP 发布路径（无真实网络/令牌） ─────────────────────────
const MOCK_TOKEN = "offline-self-test-token-not-a-credential";
function makeHttpFixture(files, tag = "v1.3.2") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "akp-publish-http-"));
  const note = path.join(dir, "release-notes.md");
  fs.writeFileSync(note, "# 正式说明\n\n本机 mock 用例。\n");
  const paths = Object.keys(files).map((name) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, files[name]);
    return p;
  });
  const argv = ["--tag", tag, "--notes", note, "--repo", "example/demo", "--assets", ...paths];
  return { plan: buildPlan(parseArgs(argv)), dir, note, paths, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
function existingRelease(overrides = {}) {
  return Object.assign({ id: 77, tag_name: "v1.3.2", name: "v1.3.2（正式版）", prerelease: false, draft: false, html_url: "https://github.com/example/demo/releases/tag/v1.3.2" }, overrides);
}
async function startFakeGitHub(config = {}) {
  const prefix = "/repos/example/demo";
  const state = {
    release: config.release ? { ...config.release } : null,
    assets: (config.assets || []).map((a) => ({ ...a })),
    createCalls: 0,
    uploadAttempts: [],
    requests: [],
    failUploadOnce: new Set(config.failUploadOnce || []),
    corruptDigestNames: new Set(config.corruptDigestNames || []),
    failCreateStatus: config.failCreateStatus || 0,
  };
  let nextAssetId = 900;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, "http://127.0.0.1");
      const route = u.pathname;
      state.requests.push({ method: req.method, path: route, query: u.search, headers: req.headers, body });
      const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      try {
        if (req.method === "GET" && route.startsWith(prefix + "/releases/tags/")) {
          return state.release ? send(200, state.release) : send(404, { message: "Not Found" });
        }
        if (req.method === "POST" && route === prefix + "/releases") {
          state.createCalls++;
          if (state.failCreateStatus) return send(state.failCreateStatus, { message: "simulated create failure" });
          const payload = JSON.parse(body.toString("utf8"));
          const rel = { id: 501, tag_name: payload.tag_name, name: payload.name, body: payload.body, prerelease: payload.prerelease, draft: payload.draft, html_url: "https://github.com/example/demo/releases/tag/" + encodeURIComponent(payload.tag_name), assets: [] };
          state.release = rel;
          return send(201, rel);
        }
        const m = route.match(/^\/repos\/example\/demo\/releases\/(\d+)\/assets$/);
        if (m) {
          const releaseId = Number(m[1]);
          if (!state.release || state.release.id !== releaseId) return send(404, { message: "Not Found" });
          if (req.method === "GET") return send(200, state.assets.filter((a) => a.releaseId === undefined || a.releaseId === releaseId));
          if (req.method === "POST") {
            const name = u.searchParams.get("name");
            state.uploadAttempts.push({ releaseId, name, size: body.length, bytes: body });
            if (state.failUploadOnce.has(name)) { state.failUploadOnce.delete(name); return send(500, { message: "simulated upload outage" }); }
            const digest = "sha256:" + sha(body);
            const asset = { releaseId, id: nextAssetId++, name, size: body.length, digest, state: "uploaded" };
            state.assets.push(asset);
            const response = { ...asset };
            if (state.corruptDigestNames.has(name)) response.digest = "sha256:" + "0".repeat(64);
            return send(201, response);
          }
        }
        return send(404, { message: "unexpected fake route " + req.method + " " + route });
      } catch (e) {
        return send(500, { message: "fake server error: " + (e && e.message ? e.message : String(e)) });
      }
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const addr = server.address();
  const base = "http://127.0.0.1:" + addr.port + prefix;
  return { state, apiBase: base, uploadBase: base, close: () => new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve())) };
}
async function withCaptured(fn) {
  const logs = [], errs = [], oldLog = console.log, oldErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.error = (...a) => errs.push(a.join(" "));
  try { return { value: await fn(), logs, errs }; }
  finally { console.log = oldLog; console.error = oldErr; }
}
async function testAsync(name, fn) {
  try { await fn(); pass++; console.log("PASS " + name); }
  catch (e) { fail++; console.error("FAIL " + name + " — " + (e && e.stack ? e.stack : String(e))); }
}

// 只允许回环 mock 地址；任何误用生产 GitHub 地址的回归都会在发请求前失败，而不是带着假 token 出网。
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) throw new Error("离线测试拒绝非回环 fetch");
  return realFetch(input, init);
};
try {
  await testAsync("HTTP 新建正式版：请求头/JSON/二进制字节与返回摘要全部核对", async () => {
    const payloads = { "alpha.bin": Buffer.from([0, 1, 2, 127, 128, 254, 255]), "资料 包.tgz": Buffer.from("release-archive-offline-fixture\n") };
    const fx = makeHttpFixture(payloads);
    const fake = await startFakeGitHub();
    try {
      const { value: r, logs, errs } = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(r.ok, true); assert.equal(r.code, 0); assert.equal(r.confirmed, 2); assert.equal(r.total, 2); assert.deepEqual(r.failures, []);
      assert.equal(fake.state.release.prerelease, false); assert.equal(fake.state.release.draft, false); assert.equal(fake.state.createCalls, 1);
      const reqs = fake.state.requests;
      assert.equal(reqs[0].method, "GET"); assert.equal(reqs[0].path, "/repos/example/demo/releases/tags/v1.3.2");
      for (const q of reqs) {
        assert.equal(q.headers.authorization, "Bearer " + MOCK_TOKEN);
        assert.equal(q.headers["user-agent"], "akp-release");
        assert.equal(q.headers.accept, "application/vnd.github+json");
        assert.equal(q.headers["x-github-api-version"], "2022-11-28");
      }
      const create = reqs.find((q) => q.method === "POST" && q.path === "/repos/example/demo/releases");
      assert.ok(create, "应创建 release");
      assert.equal(create.headers["content-type"], "application/json");
      assert.deepEqual(JSON.parse(create.body.toString("utf8")), { tag_name: "v1.3.2", name: "v1.3.2（正式版）", body: fx.plan.body, prerelease: false, draft: false, generate_release_notes: false });
      const ups = reqs.filter((q) => q.method === "POST" && q.path.endsWith("/assets"));
      assert.equal(ups.length, 2);
      fx.plan.assets.forEach((a, i) => {
        const q = ups[i];
        assert.equal(q.path, "/repos/example/demo/releases/501/assets");
        assert.equal(new URL("http://mock.invalid" + q.path + q.query).searchParams.get("name"), a.name);
        assert.equal(q.headers["content-type"], "application/octet-stream");
        assert.equal(q.body.length, a.size); assert.equal(sha(q.body), a.sha256);
        assert.ok(q.body.equals(fs.readFileSync(a.path)), "线上传的应是本地原始字节");
      });
      assert.deepEqual(fake.state.assets.map((a) => a.name), fx.plan.assets.map((a) => a.name));
      for (const a of fake.state.assets) {
        const local = fx.plan.assets.find((x) => x.name === a.name);
        assert.equal(a.size, local.size); assert.equal(a.digest, "sha256:" + local.sha256); assert.equal(a.state, "uploaded");
      }
      const text = logs.join("\n");
      assert.match(text, /release created: https:\/\/github\.com\/example\/demo\/releases\/tag\/v1\.3\.2 \(id=501, prerelease=false\)/);
      assert.match(text, /uploaded: alpha\.bin/); assert.match(text, /uploaded: 资料 包\.tgz/); assert.match(text, /发布完成：v1\.3\.2（v1\.3\.2（正式版））prerelease=false；2\/2 个资产/);
      assert.deepEqual(errs, []);
      assert.ok(!text.includes(MOCK_TOKEN), "日志不得包含令牌");
    } finally { await fake.close(); fx.cleanup(); }
  });

  await testAsync("HTTP 幂等重跑：复用同 tag，不重建/不重传，SHA-256 与大小一致才跳过", async () => {
    const fx = makeHttpFixture({ "one.bin": Buffer.from("stable-one"), "two.dat": Buffer.from("stable-two") });
    const fake = await startFakeGitHub();
    try {
      const first = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(first.value.code, 0); assert.equal(fake.state.createCalls, 1); assert.equal(fake.state.uploadAttempts.length, 2);
      const second = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(second.value.ok, true); assert.equal(second.value.code, 0); assert.equal(second.value.confirmed, 2);
      assert.equal(fake.state.createCalls, 1, "不得再次 POST /releases"); assert.equal(fake.state.uploadAttempts.length, 2, "不得再次上传");
      const text = second.logs.join("\n");
      assert.match(text, /release exists: .*\(id=501, prerelease=false\).*复用，不重复创建/);
      assert.match(text, /exists, skip: one\.bin \(10B, SHA-256 与大小一致\)/);
      assert.match(text, /exists, skip: two\.dat \(10B, SHA-256 与大小一致\)/);
      assert.deepEqual(second.errs, []);
      const assetGets = fake.state.requests.filter((q) => q.method === "GET" && /\/releases\/501\/assets$/.test(q.path));
      assert.equal(assetGets.length, 1, "新建时用响应内 assets；复用重跑应查询远端资产");
      assert.match(assetGets[0].query, /per_page=100/); assert.match(assetGets[0].query, /page=1/);
    } finally { await fake.close(); fx.cleanup(); }
  });

  await testAsync("HTTP 同名冲突：大小/摘要不符或未完成上传均拒绝覆盖，继续核对其他项", async () => {
    const fx = makeHttpFixture({ "a.bin": Buffer.from("local-a-new"), "b.bin": Buffer.from("local-b") });
    const a = fx.plan.assets.find((x) => x.name === "a.bin"), b = fx.plan.assets.find((x) => x.name === "b.bin");
    const remoteA = { id: 11, name: "a.bin", size: a.size + 7, digest: "sha256:" + a.sha256, state: "uploaded" };
    const remoteB = { id: 12, name: "b.bin", size: b.size, digest: "sha256:" + b.sha256, state: "starter" };
    const fake = await startFakeGitHub({ release: existingRelease(), assets: [remoteA, remoteB] });
    const before = JSON.stringify(fake.state.assets);
    try {
      const { value: r, errs } = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(r.ok, false); assert.equal(r.code, 1); assert.equal(r.confirmed, 0); assert.equal(r.total, 2); assert.equal(r.failures.length, 2);
      assert.ok(r.failures.every((f) => f.kind === "conflict"));
      const aFail = r.failures.find((f) => f.name === "a.bin"), bFail = r.failures.find((f) => f.name === "b.bin");
      assert.match(aFail.message, /大小不一致/); assert.match(bFail.message, /状态为 starter/);
      assert.equal(fake.state.createCalls, 0); assert.equal(fake.state.uploadAttempts.length, 0, "冲突时绝不发起覆盖上传");
      assert.equal(JSON.stringify(fake.state.assets), before, "远端冲突资产必须原样保留");
      assert.equal(fake.state.requests.filter((q) => q.method !== "GET").length, 0);
      const text = errs.join("\n");
      assert.match(text, /发布未完成：release v1\.3\.2 已存在/); assert.match(text, /不会覆盖远端/); assert.match(text, /gh release upload v1\.3\.2/);
      assert.match(text, /FAILED a\.bin/); assert.match(text, /FAILED b\.bin/);
      assert.equal(r.release.assets, undefined);
    } finally { await fake.close(); fx.cleanup(); }
  });

  await testAsync("HTTP 旧式远端资产仅返回 size：相等时可确认，但日志注明无摘要限制", async () => {
    const fx = makeHttpFixture({ "legacy.bin": Buffer.from("size-only-proof") });
    const local = fx.plan.assets[0];
    const fake = await startFakeGitHub({ release: existingRelease(), assets: [{ id: 19, name: "legacy.bin", size: local.size, state: "uploaded" }] });
    try {
      const { value: r, logs, errs } = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(r.ok, true); assert.equal(r.code, 0); assert.equal(r.confirmed, 1);
      assert.match(logs.join("\n"), /大小一致（服务端未返回 sha256 摘要）/);
      assert.equal(fake.state.uploadAttempts.length, 0); assert.deepEqual(errs, []);
    } finally { await fake.close(); fx.cleanup(); }
  });

  await testAsync("HTTP 创建失败/已有草稿/已发布轨道不符：拒绝继续且不碰资产", async () => {
    const fx = makeHttpFixture({ "a.bin": Buffer.from("must-not-upload") });
    const fake1 = await startFakeGitHub({ failCreateStatus: 422 });
    try {
      await assert.rejects(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake1.apiBase, uploadBase: fake1.uploadBase }), (e) => e instanceof PublishError && /创建 GitHub release 失败：HTTP 422 simulated create failure/.test(e.message));
      assert.equal(fake1.state.uploadAttempts.length, 0); assert.equal(fake1.state.createCalls, 1);
    } finally { await fake1.close(); }
    const fake2 = await startFakeGitHub({ release: existingRelease({ prerelease: true }) });
    try {
      await assert.rejects(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake2.apiBase, uploadBase: fake2.uploadBase }), (e) => e instanceof PublishError && /prerelease=true/.test(e.message) && /prerelease=false/.test(e.message) && /拒绝改动已有 release/.test(e.message));
      assert.equal(fake2.state.createCalls, 0); assert.equal(fake2.state.uploadAttempts.length, 0);
    } finally { await fake2.close(); }
    const fake3 = await startFakeGitHub({ release: existingRelease({ draft: true }) });
    try {
      await assert.rejects(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake3.apiBase, uploadBase: fake3.uploadBase }), (e) => e instanceof PublishError && /草稿 release/.test(e.message) && /不自动修改草稿/.test(e.message));
      assert.equal(fake3.state.createCalls, 0); assert.equal(fake3.state.uploadAttempts.length, 0);
    } finally { await fake3.close(); fx.cleanup(); }
  });

  await testAsync("HTTP 部分上传失败：保留已确认项并给 release URL/重试方法；原样重跑只补缺", async () => {
    const fx = makeHttpFixture({ "first.bin": Buffer.from("first-part"), "second.bin": Buffer.from("second-part") });
    const fake = await startFakeGitHub({ failUploadOnce: ["second.bin"] });
    try {
      const bad = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(bad.value.ok, false); assert.equal(bad.value.code, 1); assert.equal(bad.value.confirmed, 1); assert.equal(bad.value.total, 2);
      assert.equal(bad.value.failures.length, 1); assert.equal(bad.value.failures[0].name, "second.bin"); assert.equal(bad.value.failures[0].kind, "upload");
      assert.match(bad.value.failures[0].message, /HTTP 500 simulated upload outage/);
      assert.deepEqual(fake.state.assets.map((a) => a.name), ["first.bin"], "先成功的资产保留");
      const errText = bad.errs.join("\n");
      assert.match(errText, /发布未完成：release v1\.3\.2 已创建（https:\/\/github\.com\/example\/demo\/releases\/tag\/v1\.3\.2），资产确认 1\/2，失败 1 个/);
      assert.match(errText, /原样重跑本命令/); assert.match(errText, /只补传失败\/缺失的资产/);
      assert.match(bad.logs.join("\n"), /uploaded: first\.bin/);
      assert.ok(!(bad.logs.join("\n") + errText).includes(MOCK_TOKEN));

      const good = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(good.value.ok, true); assert.equal(good.value.code, 0); assert.equal(good.value.confirmed, 2); assert.deepEqual(good.value.failures, []);
      assert.equal(fake.state.createCalls, 1, "重试不重建 release");
      assert.deepEqual(fake.state.uploadAttempts.map((u) => u.name), ["first.bin", "second.bin", "second.bin"], "只重传失败项");
      assert.deepEqual(fake.state.assets.map((a) => a.name), ["first.bin", "second.bin"]);
      const text = good.logs.join("\n");
      assert.match(text, /exists, skip: first\.bin/); assert.match(text, /uploaded: second\.bin/); assert.match(text, /2\/2 个资产已在远端确认/);
      assert.deepEqual(good.errs, []);
    } finally { await fake.close(); fx.cleanup(); }
  });

  await testAsync("HTTP 上传响应摘要异常：该次不算成功；重跑以远端实际摘要核对后跳过", async () => {
    const fx = makeHttpFixture({ "digest-check.bin": Buffer.from("check-upload-digest") });
    const fake = await startFakeGitHub({ corruptDigestNames: ["digest-check.bin"] });
    try {
      const first = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(first.value.ok, false); assert.equal(first.value.code, 1); assert.equal(first.value.confirmed, 0);
      assert.equal(first.value.failures[0].kind, "upload"); assert.match(first.value.failures[0].message, /上传后 SHA-256 不一致/);
      assert.equal(fake.state.assets.length, 1, "模拟服务端已接收字节，但响应摘要不符不能计为确认");
      const second = await withCaptured(() => publish(fx.plan, MOCK_TOKEN, { apiBase: fake.apiBase, uploadBase: fake.uploadBase }));
      assert.equal(second.value.ok, true); assert.equal(second.value.code, 0); assert.equal(second.value.confirmed, 1);
      assert.equal(fake.state.uploadAttempts.length, 1, "重跑应核对已接收的远端资产而非重复上传");
      assert.match(second.logs.join("\n"), /exists, skip: digest-check\.bin \(19B, SHA-256 与大小一致\)/);
    } finally { await fake.close(); fx.cleanup(); }
  });
} finally {
  globalThis.fetch = realFetch;
}

console.log("===== " + pass + " PASS / " + fail + " FAIL =====");
if (fail) process.exitCode = 1;
