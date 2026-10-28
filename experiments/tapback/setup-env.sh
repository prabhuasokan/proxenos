#!/bin/zsh
# Writes .env for Tapback. Values are typed here, never shown or logged.
cd "${0:A:h}"
read "id?Photon project ID: "
while :; do
  read -s "secret?Photon API key, starts with pho_sk_ (hidden): "; echo
  [[ $secret == pho_sk_* ]] && break
  echo "That isn't an API key (it should start with pho_sk_). Copy it from Photon → API keys and try again."
done
read "phone?Your iMessage number or Apple ID email (e.g. +15551234567): "
umask 077
printf 'PROJECT_ID=%s\nPROJECT_SECRET=%s\nTAPBACK_PHONE=%s\n' "$id" "$secret" "$phone" > .env
echo "Saved .env. Go back to Claude and say it's done."
