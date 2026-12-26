"""Prepare a portable, versioned Pocket TTS runtime; network is opt-in per job."""
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

VERSION = "4.0.1"


def report(stage, **extra):
    print(json.dumps({"stage": stage, **extra}), flush=True)


def offline_environment(online=False):
    env = dict(os.environ)
    env.update(HF_HUB_OFFLINE="0" if online else "1", UV_OFFLINE="0" if online else "1",
               HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1", PYTHONDONTWRITEBYTECODE="1")
    return env


def run(args, online=False, cwd=None, timeout=600):
    result = subprocess.run(args, cwd=cwd, env=offline_environment(online), capture_output=True,
                            text=True, encoding="utf-8", errors="replace", timeout=timeout,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout or "Voice preparation failed.")[-5000:])
    return result.stdout


def find_environment(online):
    # uv's tool cache consists of complete isolated installations. Inspect only
    # those with the exact tested package, never the user's global Python site.
    cache = Path(os.environ.get("UV_CACHE_DIR", str(Path(os.environ["LOCALAPPDATA"]) / "uv/cache")))
    candidates = sorted((cache / "archive-v0").glob(f"*/Lib/site-packages/pocket_tts-{VERSION}.dist-info"),
                        key=lambda p: p.stat().st_mtime, reverse=True)
    code = "import pocket_tts.main,sys,json,sysconfig;print(json.dumps({'home':sys.base_prefix,'site':sysconfig.get_paths()['purelib']}))"
    last_error = ""
    for metadata in candidates[:8]:
        executable = metadata.parents[2] / "Scripts/python.exe"
        if executable.is_file():
            try:
                return json.loads(run([str(executable), "-I", "-B", "-c", code], timeout=60).strip().splitlines()[-1])
            except Exception as error:
                last_error = str(error)[-1000:]
                continue
    if not online:
        raise RuntimeError("The cached Pocket TTS installation is incomplete. Select 'Allow downloads for this repair only', then Start / repair. No downloads were attempted. " + last_error)
    report("Downloading missing voice software (Pocket TTS 4.0.1).")
    output = run(["uvx", "--from", f"pocket-tts=={VERSION}", "--python", "3.12", "python", "-I", "-B", "-c", code], online=True, timeout=900)
    return json.loads(output.strip().splitlines()[-1])


def copy_tree(source, target, packages=False):
    # Permanent hardlinks retain immutable installed payloads even if uv prunes
    # its cache. No virtual-environment launcher or absolute pyvenv.cfg is copied.
    source, target = Path(source).resolve(), Path(target)
    count = 0
    for folder, directories, files in os.walk(source, followlinks=False):
        directories[:] = [name for name in directories if name not in {"__pycache__", ".git", "tests", "test", "idlelib", "ensurepip", "include", "Include"}
                          and not (Path(folder) / name).is_symlink()]
        if not packages and Path(folder) == source:
            directories[:] = [name for name in directories if name not in {"libs", "Scripts", "share", "tcl"}]
        if not packages and Path(folder).name.lower() == "lib":
            directories[:] = [name for name in directories if name.lower() != "site-packages"]
        for name in files:
            if name.endswith((".pyc", ".pyo")) or name in {"pyvenv.cfg", "CACHEDIR.TAG"}:
                continue
            src = Path(folder) / name
            if src.is_symlink():
                continue
            dest = target / src.relative_to(source)
            dest.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.link(src, dest)
            except OSError:
                shutil.copyfile(src, dest)
            count += 1
            if count % 1500 == 0:
                report(f"Preparing local runtime: {count} files.")


def local_asset(url, online):
    from huggingface_hub import hf_hub_download
    if not url.startswith("hf://"):
        value = Path(url)
        if not value.is_file():
            raise RuntimeError("Required voice model file is missing: " + value.name)
        return value
    parts = url[5:].split("/", 2)
    repo = "/".join(parts[:2])
    if repo not in {"kyutai/pocket-tts", "kyutai/pocket-tts-without-voice-cloning"}:
        raise RuntimeError("Unexpected model repository in the tested Pocket TTS configuration.")
    filename, _, revision = parts[2].partition("@")
    return Path(hf_hub_download(repo_id=repo, filename=filename, revision=revision or None, local_files_only=not online))


def prepare(request):
    root = Path(request["root"])
    online = request.get("allowDownloads") is True
    os.environ.update(offline_environment(online))
    environment = find_environment(online)
    report("Retaining the matching Python runtime and voice dependencies.")
    root.mkdir(parents=True, exist_ok=False)
    copy_tree(environment["home"], root / "python")
    copy_tree(environment["site"], root / "python/Lib/site-packages", packages=True)
    sys.path.insert(0, environment["site"])
    import yaml
    from pocket_tts.utils.utils import get_predefined_voice
    config = yaml.safe_load((Path(environment["site"]) / "pocket_tts/config/english.yaml").read_text(encoding="utf-8"))
    assets = root / "assets"
    assets.mkdir()
    report("Preparing local model and tokenizer files (reusing cached files).")
    def asset(value, name):
        source = local_asset(value, online)
        target = assets / name
        try:
            os.link(source.resolve(), target)
        except OSError:
            shutil.copyfile(source, target)
        return "assets/" + name
    config["weights_path"] = asset(config["weights_path"], "model.safetensors")
    config["weights_path_without_voice_cloning"] = config["weights_path"]
    lookup = config["flow_lm"]["lookup_table"]
    lookup["tokenizer_path"] = asset(lookup["tokenizer_path"], "tokenizer" + Path(lookup["tokenizer_path"].split("@")[0]).suffix)
    voice_dir = Path(request["voiceDir"])
    voices = root / "voices"
    voices.mkdir()
    for file in voice_dir.glob("*.safetensors"):
        if not file.is_symlink() and file.stat().st_size <= 200 * 1024 * 1024:
            shutil.copyfile(file, voices / file.name)
    selected = Path(request.get("defaultVoice", "")).name
    chosen = voices / selected if selected else None
    if chosen and chosen.is_file():
        shutil.copyfile(chosen, assets / "default-voice.safetensors")
    else:
        asset(get_predefined_voice("english", "alba"), "default-voice.safetensors")
    (assets / "config.yaml").write_text(yaml.safe_dump(config, sort_keys=False), encoding="utf-8")
    packages = sorted((d.metadata["Name"], d.version) for d in importlib.metadata.distributions(path=[environment["site"]]))
    (root / "runtime.json").write_text(json.dumps({"version": 1, "pocketTts": VERSION, "python": sys.version.split()[0], "packages": packages}, indent=2), encoding="utf-8")
    report("Local voice files prepared.", done=True)


def verify(root, speech=False, quantize=False):
    # Imported configs may only reference files inside their pack. Clear online
    # access before model import; no default remote speaker is ever selected.
    os.environ.update(offline_environment(False))
    os.chdir(root)
    metadata = json.loads(Path("runtime.json").read_text(encoding="utf-8"))
    if metadata.get("pocketTts") != VERSION or importlib.metadata.version("pocket-tts") != VERSION:
        raise RuntimeError("Offline voice pack requires the matching Pocket TTS 4.0.1 runtime.")
    import yaml
    config = yaml.safe_load(Path("assets/config.yaml").read_text(encoding="utf-8"))
    def check(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if key.endswith("weights_path") or key == "tokenizer_path" or key == "weights_path_without_voice_cloning":
                    if child:
                        file = Path(child)
                        if file.is_absolute() or not file.resolve().is_relative_to(Path.cwd()) or not file.is_file():
                            raise RuntimeError("Offline voice pack references a missing or external model file.")
                check(child)
        elif isinstance(value, list):
            for item in value:
                check(item)
    check(config)
    import tempfile
    # Verification must succeed with empty external caches and no socket access,
    # not merely because the developer's cached model happens to be available.
    empty = tempfile.TemporaryDirectory(prefix="dca-voice-empty-")
    os.environ.update(HF_HOME=empty.name, HUGGINGFACE_HUB_CACHE=empty.name,
                      TORCH_HOME=empty.name, XDG_CACHE_HOME=empty.name)
    def deny_network(event, _args):
        if event in {"socket.connect", "socket.getaddrinfo"}:
            raise RuntimeError("Offline voice validation attempted a network connection.")
    sys.addaudithook(deny_network)
    from pocket_tts import TTSModel
    report("Validating local model and saved voice with downloads disabled.")
    model = TTSModel.load_model(config="assets/config.yaml", quantize=quantize)
    state = model.get_state_for_audio_prompt("assets/default-voice.safetensors")
    for name, module in tuple(sys.modules.items()):
        file = getattr(module, "__file__", None)
        if file and Path(file).resolve() != Path(__file__).resolve() and not str(file).startswith("<") and not Path(file).resolve().is_relative_to(root):
            raise RuntimeError("Offline voice runtime imported an external dependency: " + name)
    if speech:
        audio = model.generate_audio(state, "Voice is ready.")
        report("Offline speech verified.", samples=int(audio.numel()), rate=int(model.sample_rate), networkBlocked=True, emptyExternalCache=True, done=True)
    else:
        report("Offline model and voice verified.", done=True)
    empty.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["prepare", "verify"])
    parser.add_argument("--request")
    parser.add_argument("--root")
    parser.add_argument("--speech", action="store_true")
    parser.add_argument("--quantize", action="store_true")
    args = parser.parse_args()
    try:
        if args.action == "prepare":
            prepare(json.loads(Path(args.request).read_text(encoding="utf-8")))
        else:
            verify(Path(args.root).resolve(), args.speech, args.quantize)
    except Exception as error:
        print(json.dumps({"error": str(error)[-5000:]}), flush=True)
        sys.exit(1)
