#!/bin/bash
# Keeps the deployed Ube in step with GitHub: every minute, if the branch on GitHub has moved, update this copy
# to match it exactly and deploy. Run it once in kinako, in the background:
#   tmux new -d -s ube-autodeploy 'bash ~/ube-app/tools/autodeploy.sh'
# Stop it with: tmux kill-session -t ube-autodeploy
cd "$(dirname "$0")/.." || exit 1
while true; do
  if git fetch -q 2>/dev/null && [ "$(git rev-parse HEAD)" != "$(git rev-parse @{u})" ]; then
    git reset -q --hard @{u} && git clean -fdq public
    echo "$(date '+%F %T') deploying $(git log --oneline -1)"
    npx -y wrangler@3 deploy >/tmp/ube-autodeploy.log 2>&1 && echo "  done" || echo "  deploy failed: see /tmp/ube-autodeploy.log"
  fi
  sleep 60
done
