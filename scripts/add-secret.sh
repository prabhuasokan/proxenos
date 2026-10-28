#!/bin/zsh
# Adds or replaces one secret in .env without showing it on screen.
# Usage: scripts/add-secret.sh VERCEL_TOKEN
cd "${0:A:h}/.."
name=$1
[[ -n $name ]] || { echo "usage: $0 NAME"; exit 1; }
read -s "value?Paste $name (hidden), then press Enter: "; echo
[[ -n $value ]] || { echo "Nothing pasted, .env unchanged."; exit 1; }
touch .env && chmod 600 .env
grep -v "^$name=" .env > .env.tmp; mv .env.tmp .env
print -r -- "$name=$value" >> .env
echo "Saved $name to .env. Go back to Claude and say it's done."
