from __future__ import annotations

import os
import subprocess
import sys
import time
import webbrowser
import zipfile
from pathlib import Path

import httpx

BASE_DIR = Path(__file__).resolve().parent
OUT_IPA = BASE_DIR / "YouTubeCaNhan.ipa"
REQUIRED_IPA_ENTRIES = (
    "Payload/YouTubeCaNhan.app/YouTubeCaNhan",
    "Payload/YouTubeCaNhan.app/Info.plist",
)
REQUIRED_LAUNCH_PREFIX = "Payload/YouTubeCaNhan.app/LaunchScreen.storyboardc"


def run_git(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(BASE_DIR),
        text=True,
        capture_output=True,
        check=check,
    )


def verify_ipa_archive(ipa_path: Path) -> None:
    try:
        with zipfile.ZipFile(ipa_path, "r") as zf:
            bad_member = zf.testzip()
            if bad_member is not None:
                raise ValueError(f"File IPA bi hong tai muc: {bad_member}")
            names = set(zf.namelist())
    except zipfile.BadZipFile as exc:
        raise ValueError(f"File IPA khong phai file zip hop le: {exc}") from exc

    missing = [entry for entry in REQUIRED_IPA_ENTRIES if entry not in names]
    has_launch = any(
        name == REQUIRED_LAUNCH_PREFIX or name.startswith(REQUIRED_LAUNCH_PREFIX + "/")
        for name in names
    )
    if not has_launch:
        missing.append(REQUIRED_LAUNCH_PREFIX)
    if missing:
        raise ValueError(f"File IPA thieu thanh phan bat buoc: {', '.join(missing)}")


def wait_for_workflow_run(
    client: httpx.Client,
    full_repo: str,
    target_sha: str,
    timeout_sec: float = 600.0,
    poll_interval: float = 10.0,
) -> dict:
    start_wait = time.time()
    build_succeeded = False
    matched_run: dict | None = None

    while time.time() - start_wait < timeout_sec:
        elapsed = int(time.time() - start_wait)
        try:
            runs_resp = client.get(
                f"https://api.github.com/repos/{full_repo}/actions/runs?per_page=5"
            )
        except httpx.HTTPError as exc:
            print(f"    [{elapsed}s] Loi mang tam thoi khi kiem tra Actions: {exc}", flush=True)
            time.sleep(poll_interval)
            continue

        if runs_resp.status_code == 403:
            retry_after = runs_resp.headers.get("Retry-After")
            wait_s = poll_interval
            if retry_after and retry_after.isdigit():
                wait_s = max(poll_interval, min(float(retry_after), 60.0))
            print(f"    [{elapsed}s] GitHub API gioi han toc do (403), thu lai sau {int(wait_s)}s...", flush=True)
            time.sleep(wait_s)
            continue

        if runs_resp.status_code != 200:
            print(f"    [{elapsed}s] GitHub API tra ve HTTP {runs_resp.status_code}, thu lai...", flush=True)
            time.sleep(poll_interval)
            continue

        runs = runs_resp.json().get("workflow_runs") or []
        run_info = next((r for r in runs if r.get("head_sha") == target_sha), None)
        if run_info is None:
            print(f"    [{elapsed}s] Dang cho workflow khoi tao cho commit {target_sha[:7]}...", flush=True)
            time.sleep(poll_interval)
            continue

        st = run_info.get("status")
        concl = run_info.get("conclusion")
        print(f"    [{elapsed}s] Trang thai bien dich ({target_sha[:7]}): {st} {concl or ''}", flush=True)
        if st == "completed":
            if concl != "success":
                print(f"\n[!] Bien dich gap loi ({concl}). Xem chi tiet tai: {run_info.get('html_url')}")
                sys.exit(1)
            build_succeeded = True
            matched_run = run_info
            break

        time.sleep(poll_interval)

    if not build_succeeded or matched_run is None:
        print(
            f"\n[!] Qua thoi gian cho ({int(timeout_sec)}s) cho commit {target_sha[:7]} "
            "nhung GitHub Actions chua hoan tat thanh cong. Khong tai de file IPA cu."
        )
        sys.exit(1)

    return matched_run


def download_and_verify_ipa(
    client: httpx.Client,
    download_url: str,
    out_path: Path = OUT_IPA,
) -> int:
    tmp_path = out_path.with_suffix(".ipa.tmp")
    try:
        dl = client.get(download_url)
        if dl.status_code != 200:
            raise RuntimeError(f"Tai IPA that bai (HTTP {dl.status_code})")
        tmp_path.write_bytes(dl.content)
        verify_ipa_archive(tmp_path)
        os.replace(tmp_path, out_path)
        return len(dl.content)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def main() -> None:
    print("=" * 70)
    print("  TRINH TU DONG DONG GOI FILE .IPA CHO IPHONE (YOUTUBE CA NHAN)")
    print("=" * 70)
    print("\nCong cu nay se day ma nguon len GitHub cua ban de may Mac dam may")
    print("bien dich ra file 'YouTubeCaNhan.ipa' va tai thang ve thu muc nay.\n")

    print("Buoc 1: Tao 1 Token GitHub de tao kho va tai file .ipa tu dong:")
    print("  - Mo: https://github.com/settings/tokens/new?scopes=repo,workflow&description=YouTubeIPA")
    print("  - Keo xuong bam nut xanh 'Generate token' -> Copy ma ghp_...\n")

    open_tok = input("Bam Enter de mo trang lay Token GitHub tren trinh duyet (hoac go N de bo qua): ").strip()
    if open_tok.lower() != "n":
        webbrowser.open("https://github.com/settings/tokens/new?scopes=repo,workflow&description=YouTubeIPA")

    token = input("\nDan ma GitHub Token (ghp_... hoac github_pat_...) vao day: ").strip()
    if not token:
        print("Chua nhap token. Dung lai.")
        sys.exit(1)

    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }

    with httpx.Client(headers=headers, timeout=25.0, follow_redirects=True) as client:
        me = client.get("https://api.github.com/user")
        if me.status_code != 200:
            print(f"Token khong hop le ({me.status_code}): {me.text}")
            sys.exit(1)
        username = me.json()["login"]
        repo_name = "youtube-ca-nhan-ios"
        full_repo = f"{username}/{repo_name}"

        print(f"\n[*] Dang chuan bi kho GitHub: {full_repo} ...")
        repo_check = client.get(f"https://api.github.com/repos/{full_repo}")
        if repo_check.status_code == 404:
            cr = client.post(
                "https://api.github.com/user/repos",
                json={
                    "name": repo_name,
                    "private": False,  # Public repo gets unlimited free macOS Actions minutes!
                    "description": "Standalone iOS YouTube Personal App Builder",
                },
            )
            if cr.status_code not in (200, 201):
                print(f"Khong tao duoc repo: {cr.text}")
                sys.exit(1)

        # Ensure git commit & push
        if not (BASE_DIR / ".git").exists():
            run_git("init")
        run_git("config", "user.name", username, check=False)
        run_git("config", "user.email", f"{username}@users.noreply.github.com", check=False)
        run_git("add", "-A")
        run_git("commit", "-m", "Build standalone iPhone YouTube IPA", check=False)
        run_git("branch", "-M", "main")

        push_url = f"https://{username}:{token}@github.com/{full_repo}.git"
        print("[*] Dang day ma nguon Swift iOS len may bien dich macOS...")
        push_res = run_git("push", "--force", push_url, "main", check=False)
        if push_res.returncode != 0:
            print("Loi khi push:", push_res.stderr)
            sys.exit(1)

        # Remove token from local git config if any remote was set
        run_git("remote", "remove", "origin", check=False)
        run_git("remote", "add", "origin", f"https://github.com/{full_repo}.git", check=False)

        target_sha = run_git("rev-parse", "HEAD").stdout.strip()
        if not target_sha:
            print("[!] Khong lay duoc commit SHA hien tai.")
            sys.exit(1)

        print(f"[*] Da kich hoat bien dich Xcode cho commit {target_sha[:7]}: https://github.com/{full_repo}/actions")
        print("[*] Dang cho may Mac bien dich file YouTubeCaNhan.ipa (thuong mat ~2-3 phut)...")

        time.sleep(8)
        wait_for_workflow_run(client, full_repo, target_sha, timeout_sec=600.0, poll_interval=10.0)

        # Download YouTubeCaNhan.ipa from Release 'latest-ipa'
        print("\n[*] Bien dich THANH CONG! Dang tai va xac thuc YouTubeCaNhan.ipa ve may tinh...")
        rel_resp = client.get(f"https://api.github.com/repos/{full_repo}/releases/tags/latest-ipa")
        if rel_resp.status_code == 200:
            assets = rel_resp.json().get("assets") or []
            ipa_asset = next((a for a in assets if a["name"].endswith(".ipa")), None)
            if ipa_asset:
                try:
                    nbytes = download_and_verify_ipa(client, ipa_asset["browser_download_url"], OUT_IPA)
                except Exception as exc:
                    print(f"\n[!] Loi khi tai/xac thuc file IPA: {exc}")
                    print("    File IPA cu (neu co) duoc giu nguyen.")
                    sys.exit(1)
                size_mb = round(nbytes / (1024 * 1024), 2)
                print("\n" + "=" * 70)
                print(f"  DA TAI XONG FILE IPA ({size_mb} MB):")
                print(f"  👉 {OUT_IPA}")
                print("=" * 70)
                print("\nBuoc cuoi: Cai vao iPhone bang Sideloadly (https://sideloadly.io):")
                print("  1. Cam cap iPhone vao may tinh -> Mo Sideloadly -> Nhap Apple ID.")
                print(f"  2. Keo file {OUT_IPA} tha vao Sideloadly -> Bam Start.")
                print("  3. Tren iPhone: Cai dat -> Cai dat chung -> Quan ly VPN & Thiet bi -> Tin cay.")
                print("  4. Neu iOS 16/17/18 hoi Che do nha phat trien: Cai dat -> Quyen rieng tu & Bao mat -> Che do nha phat trien -> Bat.\n")
                return

        print(f"[!] Khong tim thay asset .ipa trong release 'latest-ipa'. Tai thu cong tai: https://github.com/{full_repo}/releases")
        sys.exit(1)


if __name__ == "__main__":
    main()
