"""Set LANDAPAY live credentials on prod .env and restart PM2.

Reads secrets from env:
  LANDAPAY_API_KEY
  LANDAPAY_WEBHOOK_SECRET
  DEPLOY_SSH_PASSWORD
Never prints secret values.
"""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path

import paramiko

HOST = "13.140.160.248"
APP = "/root/apps/BackDeportivospro"
ENV_PATH = f"{APP}/.env"


def run(c, cmd, timeout=120):
    print(">>>", cmd[:180])
    _, out, err = c.exec_command(cmd, timeout=timeout, get_pty=True)
    text = (out.read() + err.read()).decode("utf-8", errors="replace")
    code = out.channel.recv_exit_status()
    print(text[-4000:])
    if code != 0:
        raise SystemExit(f"exit {code}")
    return text


def upsert_env(content: str, key: str, value: str) -> str:
    line = f"{key}={value}"
    pattern = re.compile(rf"(?m)^{re.escape(key)}=.*$")
    if pattern.search(content):
        return pattern.sub(line, content)
    if content and not content.endswith("\n"):
        content += "\n"
    return content + f"\n# Landa Pay live\n{line}\n"


def main():
    password = os.environ.get("DEPLOY_SSH_PASSWORD", "")
    api_key = os.environ.get("LANDAPAY_API_KEY", "").strip()
    webhook = os.environ.get("LANDAPAY_WEBHOOK_SECRET", "").strip()
    if not password:
        sys.exit("DEPLOY_SSH_PASSWORD required")
    if not api_key.startswith("lp_sk_live_"):
        sys.exit("LANDAPAY_API_KEY must be lp_sk_live_…")
    if not webhook.startswith("whsec_"):
        sys.exit("LANDAPAY_WEBHOOK_SECRET must start with whsec_")

    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(
        HOST,
        username="root",
        password=password,
        timeout=60,
        allow_agent=False,
        look_for_keys=False,
    )
    sftp = c.open_sftp()
    with sftp.open(ENV_PATH, "r") as f:
        raw = f.read().decode("utf-8", errors="replace")
    next_env = upsert_env(raw, "LANDAPAY_API_KEY", api_key)
    next_env = upsert_env(next_env, "LANDAPAY_WEBHOOK_SECRET", webhook)
    bak = ENV_PATH + ".bak_landapay"
    with sftp.open(bak, "w") as f:
        f.write(raw)
    with sftp.open(ENV_PATH, "w") as f:
        f.write(next_env)
    sftp.close()
    print("updated .env (backup .bak_landapay)")

    run(
        c,
        f"""cd {APP}
pm2 restart backdeportivospro --update-env
sleep 4
curl -fsS http://127.0.0.1:3009/health; echo
curl -fsS http://127.0.0.1:3009/api/payments/landapay/status; echo
node -e "require('dotenv').config(); const k=process.env.LANDAPAY_API_KEY||''; const w=process.env.LANDAPAY_WEBHOOK_SECRET||''; console.log(JSON.stringify({{live:k.startsWith('lp_sk_live_'), webhookSet:w.startsWith('whsec_'), keyLen:k.length, webhookLen:w.length}}))"
""",
        180,
    )
    c.close()
    print("LANDAPAY_LIVE_OK")


if __name__ == "__main__":
    main()
