#!/usr/bin/env bash
# ASReview's model code in the venv, the way the desktop bundle has it
# (scripts/build_python_bundle.sh, scripts/BUNDLE_DEPS.md "ASReview"): the
# bundle's extra dependencies, which include those asreview's model code
# imports, then asreview itself --no-deps. Its full dependency tree is not
# installable from wheels and is not what the app ships. Expects the venv to be
# active; keeps the versions already installed where they satisfy.
set -euo pipefail
cd "$(dirname "$0")/../.."
uv pip install -r scripts/bundle-extra-requirements.in
uv pip install --no-deps -r scripts/bundle-asreview-requirements.txt
