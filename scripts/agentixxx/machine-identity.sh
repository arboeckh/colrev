# Sourced. The machine's own git identity, for the tests' throwaway commits, in the config git
# reads first (~/.config/git/config) and not in ~/.gitconfig: the app puts the signed-in
# account's identity in place of the first (git-identity.ts), and the second would win over it.
machine_identity() {
  local xdg="$HOME/.config/git/config" email="agentixxx@users.noreply.github.com"
  # Machines built before this have it in ~/.gitconfig.
  if [ "$(git config --file "$HOME/.gitconfig" user.email 2>/dev/null)" = "$email" ]; then
    git config --file "$HOME/.gitconfig" --unset-all user.name || true
    git config --file "$HOME/.gitconfig" --unset-all user.email || true
  fi
  mkdir -p "$(dirname "$xdg")"
  git config --file "$xdg" user.name agentixxx
  git config --file "$xdg" user.email "$email"
}
