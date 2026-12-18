"""Run with python tests/profile.test.py on Windows. Only test copies access DPAPI."""
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import shutil
from socketserver import TCPServer
import subprocess
import tempfile
from threading import Thread
import unittest


TESTS = Path(__file__).resolve().parent
SCRIPT = TESTS.parent / "session-models" / "model-profile.ps1"
FAKES = ("fake-profile-key-A", "fake-profile-key-B", "fake-profile-replaced")


class ModelList(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.calls.append((self.path, self.headers.get("Authorization"),
                                  self.headers.get("x-api-key"), self.headers.get("x-goog-api-key")))
        ids = ["shared", "shared", "bad id", self.path.split("/")[1] + "-only"]
        data = {"data": [{"id": item} for item in ids]}
        if self.path.startswith("/mixed/"):
            data["data"] += [
                {"id": "gpt-image-2.6-flare"}, {"id": "openai/gpt-image-2.6-sunburst"},
                {"id": "paint", "supported_endpoint_types": ["/v1/images/generations"]},
                {"id": "canvas", "type": "image_generation"},
                {"id": "art", "architecture": {"output_modalities": ["image"]}},
                {"id": "only-pixels", "endpoints": ["chat"], "output_modalities": ["image"]},
                {"id": "vision-chat", "input_modalities": ["image", "text"], "output_modalities": ["text"]},
                {"id": "multi", "endpoints": ["images/generations", "chat/completions"], "outputModalities": ["text", "image"]},
            ]
        if self.path.startswith("/only/"):
            data = {"data": [{"id":"gpt-image-1-mini"},{"id":"dall-e-3"}]}
        if "/v1beta/models" in self.path:
            data = {"models": [{"name": "models/" + item} for item in ids]}
            data["models"].append({"name": "models/gemini-2.5-flash-image-preview", "supportedGenerationMethods": ["generateContent"]})
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@unittest.skipUnless(os.name == "nt", "Requires Windows PowerShell 5.1 and DPAPI")
class ProfileTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        cls.ps = [str(shell), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned"]
        cls.server = TCPServer(("127.0.0.1", 0), ModelList)
        cls.base = "http://127.0.0.1:" + str(cls.server.server_address[1])
        thread = Thread(target=cls.server.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=TESTS, prefix=".profile-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.profile = self.root / "antigravity-diy/data/gateway-profile.dat"
        self.profile.parent.mkdir(parents=True)
        self.script = self.root / "tools" / SCRIPT.name
        self.script.parent.mkdir()
        shutil.copyfile(SCRIPT, self.script)
        shutil.copyfile(SCRIPT.with_name("image-only.json"), self.script.with_name("image-only.json"))
        self.env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "PATH", "ComSpec")}
        for name in ("TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData"):
            self.env[name] = str(self.root)
        self.server.calls = []
        self.a = dict(name="甲", url=self.base + "/a", protocol="openai", key=FAKES[0],
                      enabled=True, models=["shared"], goalShortcut=False,
                      options=[dict(modelId="shared", supportsImages=False, thinkingBudget=0)])
        self.b = dict(name="乙", url=self.base + "/b", protocol="openai", key=FAKES[1],
                      enabled=True, models=["shared"], route="responses",
                      options=[dict(modelId="shared", supportsImages=True)])

    def powershell(self, args, payload=None):
        result = subprocess.run(self.ps + args, cwd=self.root, env=self.env,
                                input=json.dumps(payload, ensure_ascii=False).encode(),
                                capture_output=True, timeout=25)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, b"")
        return result.stdout

    def request(self, action, ok=True, **values):
        if action == "list":
            self.assertTrue(values["url"].startswith(self.base + "/"))
        output = self.powershell(["-File", str(self.script), "-Request"], dict(action=action, **values))
        for key in FAKES:
            self.assertNotIn(key.encode(), output)
        reply = json.loads(output)
        if ok is not None:
            self.assertIs(reply["ok"], ok, reply)
        if not reply["ok"]:
            self.assertTrue(reply["error"].strip())
        return reply

    def dpapi(self, operation, data=None):
        # Independent ProtectedData fixture for the synthetic v1 file and v2 checks.
        preamble = """
        $ErrorActionPreference = 'Stop'
        if ($PSVersionTable.PSVersion.ToString(2) -ne '5.1') { throw 'Expected Windows PowerShell 5.1' }
        Add-Type -AssemblyName System.Security
        $file = Join-Path $PWD 'antigravity-diy/data/gateway-profile.dat'
        """
        if operation == "protect":
            self.powershell(["-Command", preamble + """
            $stream = [IO.MemoryStream]::new()
            [Console]::OpenStandardInput().CopyTo($stream)
            $bytes = [Security.Cryptography.ProtectedData]::Protect($stream.ToArray(), $null, 'CurrentUser')
            [IO.File]::WriteAllBytes($file, $bytes)
            """], data)
        else:
            raw = self.powershell(["-Command", preamble + """
            $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $null, 'CurrentUser')
            [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
            """])
            return json.loads(raw)

    def test_discovery_filters_image_generation_but_keeps_vision(self):
        args = dict(protocol="openai", key=FAKES[0])
        mixed = self.request("list", url=self.base + "/mixed", **args)
        self.assertEqual(mixed["models"], ["shared", "mixed-only", "vision-chat", "multi"])
        self.assertEqual(set(mixed["imageModels"]), {"gpt-image-2.6-flare", "openai/gpt-image-2.6-sunburst",
                                                      "paint", "canvas", "art", "only-pixels"})
        only = self.request("list", ok=False, url=self.base + "/only", **args)
        self.assertIn("生图专用模型", only["error"])
        self.assertEqual(only["models"], [])
        wrong = self.request("list", ok=False, url=self.base + "/v1/images/generations", **args)
        self.assertIn("生图接口", wrong["error"])
        self.assertEqual(len(self.server.calls), 2)
        self.assertFalse(self.profile.exists())

    def test_reject_image_save_and_preserve_existing_models(self):
        identity = self.request("save", revision=0, **self.a)["providerId"]
        before = self.profile.read_bytes()
        for model in ("gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "openai/GPT-IMAGE-1",
                      "dall-e-3", "google/imagen-4.0-generate-001", "gemini-3-pro-image-preview",
                      "black-forest-labs/FLUX.1-dev", "Qwen/Qwen-Image-Edit"):
            with self.subTest(model=model):
                edit = dict(self.a, models=["shared", model], providerId=identity, revision=1)
                self.assertIn("生图专用模型", self.request("save", ok=False, **edit)["error"])
                self.assertEqual(before, self.profile.read_bytes())
        self.assertEqual(self.server.calls, [])

    def test_hidden_legacy_images_do_not_break_startup_or_change_profile(self):
        legacy = dict(self.a, models=["gpt-image-2.6-sunburst", "shared", "gpt-image-2.6-flare"],
                      options=[dict(modelId="gpt-image-2.6-flare", maxTokens=2048),
                               dict(modelId="shared", supportsImages=True)])
        self.dpapi("protect", legacy)
        before = self.profile.read_bytes()
        public, = self.request("load")["providers"]
        self.assertEqual(public["models"], ["shared"])
        self.assertEqual(public["omittedImages"], 2)
        self.assertEqual(public["options"], [legacy["options"][1]])
        probe = """
        $ErrorActionPreference = 'Stop'
        . .\\tools\\model-profile.ps1
        $runtime = @(Get-ProviderRuntime (Read-ProviderStore))
        ConvertTo-Json -Compress -InputObject @($runtime | ForEach-Object { $_.Public.models })
        """
        self.assertEqual(json.loads(self.powershell(["-Command", probe])), ["shared"])
        self.assertEqual(before, self.profile.read_bytes())
        self.dpapi("protect", dict(legacy, models=["gpt-image-2.6-flare"], options=[]))
        self.assertEqual(json.loads(self.powershell(["-Command", probe])), [])

    def test_preset_name_is_optional_and_does_not_control_identity_or_protocol(self):
        base = dict(self.a, models=["renamed-alias"], options=[], protocol="anthropic")
        bad = self.request("save", ok=False, revision=0, preset="unknown", **base)
        self.assertIn("预设", bad["error"])
        self.assertFalse(self.profile.exists())
        reply = self.request("save", revision=0, preset="anthropic", **base)
        uid = reply["providerId"]
        item, = self.request("load")["providers"]
        self.assertEqual((item["id"], item["preset"], item["route"]), (uid, "anthropic", "messages"))
        # A pre-preset client can still edit the same instance.
        changed = dict(base, key="", keepKey=True, providerId=uid, name="renamed")
        result = self.request("save", revision=1, **changed)
        self.assertEqual(result["providers"][0]["preset"], "anthropic")
        self.request("save", ok=False, revision=2, preset="deepseek", **dict(changed,url=self.b["url"]))
        self.assertEqual(self.server.calls, [])
        self.assertEqual(self.request("load")["revision"], 2)

    def test_same_model_isolated_keys_routes_and_explicit_false(self):
        first = self.request("load")
        self.assertEqual((first["revision"], first["providers"]), (0, []))
        self.assertFalse(self.profile.exists())
        a = self.request("save", revision=0, **self.a)["providerId"]
        b = self.request("save", revision=1, **self.b)["providerId"]
        self.assertNotEqual(a, b)
        state = self.request("load")
        self.assertEqual(state["revision"], 2)
        self.assertIs(state["goalShortcut"], False)
        providers = {p["id"]: p for p in state["providers"]}
        self.assertEqual(set(providers), {a, b})
        self.assertEqual((providers[a]["route"], providers[b]["route"]), ("chat", "responses"))
        self.assertIs(providers[a]["options"][0]["supportsThinking"], False)
        self.assertIs(providers[a]["options"][0]["supportsImages"], False)
        self.assertIs(providers[b]["options"][0]["supportsImages"], True)
        self.assertNotIn("supportsThinking", providers[b]["options"][0])
        for identity, name, path in [(b, "乙", "b"), (a, "甲", "a")]:
            item = providers[identity]
            self.assertEqual((item["name"], item["models"]), (name, ["shared"]))
            self.assertIs(item["hasKey"], True)
            self.assertNotIn("key", item)
            models = self.request("list", providerId=identity, url=item["url"],
                                  protocol=item["protocol"], keepKey=True)
            self.assertEqual(models["models"], ["shared", path + "-only"])
        self.assertEqual(self.server.calls, [
            ("/b/v1/models", "Bearer " + FAKES[1], None, None),
            ("/a/v1/models", "Bearer " + FAKES[0], None, None),
        ])
        encrypted = self.profile.read_bytes()
        for secret in (*FAKES, self.base, "shared"):
            self.assertNotIn(secret.encode(), encrypted)
        saved = self.dpapi("unprotect")
        self.assertEqual((saved["version"], saved["revision"]), (2, 2))
        self.assertEqual({p["id"]: p["key"] for p in saved["providers"]}, {a: FAKES[0], b: FAKES[1]})
        self.assertFalse(list(self.profile.parent.glob("gateway-profile.dat.*.tmp")))

    def test_key_reuse_bound_to_provider_url_and_protocol(self):
        identity = self.request("save", revision=0, **self.a)["providerId"]
        update = dict(self.a, revision=1, providerId=identity, key="", keepKey=True)
        before = self.profile.read_bytes()
        for change in (dict(url=self.b["url"]), dict(protocol="anthropic"),
                       dict(providerId="0" * 32), dict(providerId="")):
            for action in ("list", "save"):
                with self.subTest(action=action, change=change):
                    self.request(action, ok=False, **dict(update, **change))
                    self.assertEqual(self.profile.read_bytes(), before)
                    self.assertEqual(self.server.calls, [])
        replacement = dict(update, url=self.b["url"], protocol="anthropic", key=FAKES[2], keepKey=False)
        changed = self.request("save", **replacement)
        self.assertEqual(changed["providerId"], identity)
        self.assertEqual(changed["providers"][0]["route"], "messages")
        self.request("list", providerId=identity, url=self.b["url"], protocol="anthropic", keepKey=True)
        self.assertEqual(self.server.calls, [("/b/v1/models", None, FAKES[2], None)])

    def test_legacy_profile_migrates_on_first_save(self):
        self.dpapi("protect", dict(Url=self.a["url"], Key=FAKES[0], Protocol="openai",
                                   GoalShortcut=True, Models=["shared"],
                                   Options=[dict(modelId="shared", supportsVideo=False)]))
        original = self.profile.read_bytes()
        state = self.request("load")
        self.assertEqual(self.profile.read_bytes(), original)
        self.assertEqual(state["revision"], 0)
        self.assertIs(state["goalShortcut"], True)
        provider, = state["providers"]
        self.assertEqual(provider["id"], "primary")
        self.assertIs(provider["enabled"], False)
        self.assertIs(provider["hasKey"], True)
        self.assertIs(provider["options"][0]["supportsVideo"], False)
        self.request("save", revision=0, goalShortcut=True, **self.b)
        loaded = self.request("load")
        self.assertEqual(loaded["revision"], 1)
        self.assertEqual(len(loaded["providers"]), 2)
        self.assertIn(provider, loaded["providers"])
        saved = self.dpapi("unprotect")
        self.assertEqual(saved["version"], 2)
        self.assertEqual({p["id"]: p["key"] for p in saved["providers"]}["primary"], FAKES[0])
        self.request("list", providerId="primary", url=self.a["url"], protocol="openai", keepKey=True)
        self.assertEqual(self.server.calls, [("/a/v1/models", "Bearer " + FAKES[0], None, None)])

    def test_legacy_protocol_route_and_enabled_flag(self):
        for protocol, route, expected in [
            ("genai", "genai", ("/b/v1beta/models?pageSize=1000", None, None, FAKES[1])),
            ("anthropic", "messages", ("/b/v1/models", None, FAKES[1], None)),
        ]:
            with self.subTest(protocol=protocol):
                self.server.calls = []
                self.dpapi("protect", dict(Url=self.b["url"], Protocol=protocol, Key=FAKES[1],
                                           Enabled=True, Models=["shared"]))
                provider, = self.request("load")["providers"]
                self.assertIs(provider["enabled"], True)
                self.assertEqual((provider["protocol"], provider["route"]), (protocol, route))
                listing = self.request("list", providerId=provider["id"], url=provider["url"],
                                       protocol=provider["protocol"], keepKey=True)
                self.assertEqual(listing["models"], ["shared", "b-only"])
                self.assertEqual(self.server.calls, [expected])
                updated = self.request("save", revision=0, providerId=provider["id"], keepKey=True, **provider)
                self.assertEqual(updated["providers"][0]["route"], route)

    def test_persistent_needs_explicit_boolean_permission(self):
        model = "gpt-6.3-astra"
        values = dict(self.a, models=[model], route="responses",
                      options=[dict(modelId=model, effort="persistent", effortRoute="responses")])
        for flag in (False, "true", 1):
            with self.subTest(flag=flag):
                self.request("save", ok=False, revision=0, allowPersistent=flag, **values)
                self.assertFalse(self.profile.exists())
        self.request("save", revision=0, allowPersistent=True, **values)
        provider, = self.request("load")["providers"]
        self.assertIs(provider["allowPersistent"], True)
        self.assertEqual(provider["options"], values["options"])

    def test_stale_or_missing_revision_cannot_overwrite(self):
        first = self.request("save", revision=0, **self.a)
        before = self.profile.read_bytes()
        for revision in ({}, {"revision": 0}, {"revision": True}):
            with self.subTest(revision=revision):
                self.request("save", ok=False, **revision, **self.b)
                self.assertEqual(self.profile.read_bytes(), before)
        self.assertEqual(self.request("load")["providers"], first["providers"])

    def test_two_writers_one_revision(self):
        self.request("save", revision=0, **self.a)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda name: self.request("save", ok=None, revision=1,
                                                              **dict(self.b, name=name)), ["乙", "丙"]))
        self.assertEqual(sum(r["ok"] for r in results), 1)
        winner = next(r for r in results if r["ok"])
        loaded = self.request("load")
        self.assertEqual(loaded["revision"], 2)
        self.assertEqual(loaded["providers"], winner["providers"])

    def test_corrupt_profile_not_silently_overwritten(self):
        self.profile.write_bytes(b"synthetic-corrupt-file")
        self.request("load", ok=False)
        self.request("save", ok=False, revision=0, **self.a)
        self.assertEqual(self.profile.read_bytes(), b"synthetic-corrupt-file")


if __name__ == "__main__":
    unittest.main(verbosity=2)
