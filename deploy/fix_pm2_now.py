import os
import time
import paramiko

HOST = "13.140.160.248"
PASSWORD = os.environ.get("DEPLOY_SSH_PASSWORD", "")
APP = "/root/apps/BackDeportivospro"


def run(client, cmd, timeout=300):
    print(">>>", cmd[:240])
    _, out, err = client.exec_command(cmd, timeout=timeout, get_pty=True)
    text = (out.read() + err.read()).decode(errors="replace")
    code = out.channel.recv_exit_status()
    print(text[-7000:])
    return code, text


def main():
    if not PASSWORD:
        raise SystemExit("DEPLOY_SSH_PASSWORD missing")
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(
        HOST,
        username="root",
        password=PASSWORD,
        timeout=60,
        allow_agent=False,
        look_for_keys=False,
    )

    run(
        c,
        f"""
cd {APP} &&
cp .env /tmp/backdep.env.bak &&
git remote -v &&
git fetch origin --prune &&
git status -sb &&
git rev-parse origin/main &&
git clean -fd &&
git reset --hard origin/main &&
cp /tmp/backdep.env.bak .env &&
echo COMMIT=$(git log -1 --oneline) &&
test -f src/services/teamsService.js && echo HAS_TEAMS_SERVICE || echo MISSING_TEAMS_SERVICE &&
test -f src/services/sofascoreService.js && echo HAS_SOFA || echo MISSING_SOFA
""".strip(),
        180,
    )

    run(c, f"cd {APP} && export PUPPETEER_SKIP_DOWNLOAD=1 && npm ci --omit=dev", 700)

    run(
        c,
        f"""
cd {APP} &&
pm2 delete backdeportivospro >/dev/null 2>&1 || true
pm2 start ecosystem.config.cjs --name backdeportivospro --update-env
pm2 save
sleep 7
pm2 show backdeportivospro | sed -n '1,28p'
curl -fsS http://127.0.0.1:3009/health; echo
curl -fsS https://api.picks.matupicks.app/health; echo
""".strip(),
        180,
    )

    run(
        c,
        f"""
cd {APP} && node -e "require('dotenv').config(); const {{db}}=require('./src/config/database'); (async()=>{{ const q=await db.from('abet').select('home_team_name,away_team_name,prediction,state').eq('home_team_name','América de Cali').eq('away_team_name','Deportivo Cali').limit(3); console.log(JSON.stringify(q.data||q.error)); process.exit(0); }})()"
""".strip(),
        60,
    )
    c.close()
    print("FIXED")


if __name__ == "__main__":
    main()
