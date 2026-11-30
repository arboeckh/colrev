"""The app is standalone: it ships everything it needs, and never uses Docker.

Some colrev packages run a Docker container. Whether a project lists them used
to depend on whether Docker happened to be running on the machine that created
it, and settings.json travels with the project, so they failed on any machine
where Docker is missing or cannot run them. Three things keep Docker out:

- ``init_project`` always creates light projects (no Docker steps);
- :func:`without_docker_steps` skips the steps of projects that do list them
  (created by colrev's CLI or an older version of the app);
- :func:`disable_docker` makes any use that is left fail at once, e.g. the
  engine's own probes at project creation and at the end of each operation.
"""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any
from typing import Iterator

import colrev.review_manager

DOCKER_PACKAGES = frozenset(
    {
        "colrev.grobid_tei",
        "colrev.ocrmypdf",
        "colrev.paper_md",
        "colrev.prisma",
        "colrev.website_screenshot",
    }
)


def disable_docker() -> None:
    """Make the Docker client refuse to connect, in this process and its children.

    An address the client cannot parse fails before any socket is opened, on
    every platform, with the ``DockerException`` the engine handles as "Docker
    is not installed".
    """
    os.environ["DOCKER_HOST"] = "disabled://"


def _package(endpoint: Any) -> str:
    if isinstance(endpoint, dict):
        return endpoint.get("endpoint", "")
    return getattr(endpoint, "endpoint", "")


@contextmanager
def without_docker_steps(
    review_manager: colrev.review_manager.ReviewManager,
) -> Iterator[None]:
    """Hide the project's Docker-backed steps while an operation runs.

    In memory only, and undone afterwards: settings.json belongs to everyone
    who shares the project, so the body must not save the settings.
    """
    settings = review_manager.settings
    lists = [
        settings.pdf_get.pdf_get_package_endpoints,
        settings.pdf_prep.pdf_prep_package_endpoints,
        settings.data.data_package_endpoints,
    ]
    originals = [list(endpoints) for endpoints in lists]
    try:
        for endpoints in lists:
            endpoints[:] = [e for e in endpoints if _package(e) not in DOCKER_PACKAGES]
        yield
    finally:
        for endpoints, original in zip(lists, originals):
            endpoints[:] = original
