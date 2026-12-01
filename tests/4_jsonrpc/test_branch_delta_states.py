#!/usr/bin/env python
"""get_branch_delta reports the state of each record the approved version lacks.

The Approve step counts only the records that have passed every step. Records
can be new on the working copy or already in the approved version at an
earlier state, so the delta has to give the states of both: new records in
`delta_by_state`, changed ones in `changed_by_state`.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Generator

import git
import pytest

import colrev.constants
import colrev.ops.init
from colrev.ui_jsonrpc.handler import JSONRPCHandler

PROJECT_ID = "branch_delta_project"


def _records_bib(entries: list[tuple[str, str]]) -> str:
    blocks = []
    for record_id, status in entries:
        blocks.append(
            "\n".join(
                [
                    f"@article{{{record_id},",
                    f"   colrev_origin                 = {{import.bib/{record_id}}},",
                    f"   colrev_status                 = {{{status}}},",
                    f"   title                         = {{Study {record_id}}},",
                    "   author                        = {Doe, Jane},",
                    "   year                          = {2021},",
                    "   journal                       = {Journal A},",
                    "}",
                ]
            )
        )
    return "\n\n".join(blocks) + "\n"


def _request(handler: JSONRPCHandler, method: str, params: dict) -> dict:
    return handler.handle_request(
        {"jsonrpc": "2.0", "method": method, "params": params, "id": 1}
    )


@pytest.fixture(scope="module")
def project(tmp_path_factory, session_mocker) -> Generator[Path, None, None]:
    root = tmp_path_factory.mktemp("branch_delta_projects")
    session_mocker.patch(
        "colrev.env.environment_manager.EnvironmentManager.get_name_mail_from_git",
        return_value=("Test User", "test@example.com"),
    )
    session_mocker.patch.object(
        colrev.constants.Filepaths, "REGISTRY_FILE", root / "reg.json"
    )

    project_path = root / PROJECT_ID
    project_path.mkdir()
    original_cwd = os.getcwd()
    os.chdir(project_path)
    try:
        colrev.ops.init.Initializer(
            review_type="literature_review", target_path=project_path, light=True
        )
    finally:
        os.chdir(original_cwd)

    # Commits skip the project's hooks: they move statuses on (rev_included
    # became rev_synthesized), and these states are the point of the test.
    repo = git.Repo(project_path)
    base_branch = repo.active_branch.name
    records_path = project_path / "data" / "records.bib"
    records_path.parent.mkdir(parents=True, exist_ok=True)

    # The approved version: R1 and R2 at earlier steps, R3 untouched later.
    records_path.write_text(
        _records_bib(
            [("R1", "md_processed"), ("R2", "rev_included"), ("R3", "md_processed")]
        ),
        encoding="utf-8",
    )
    repo.git.add("data/records.bib")
    repo.git.commit("--no-verify", "-m", "Approved records")

    # The working copy: R1 excluded, R2 synthesized, R3 unchanged, R4 new and synthesized.
    repo.git.checkout("-b", "dev")
    records_path.write_text(
        _records_bib(
            [
                ("R1", "rev_prescreen_excluded"),
                ("R2", "rev_synthesized"),
                ("R3", "md_processed"),
                ("R4", "rev_synthesized"),
            ]
        ),
        encoding="utf-8",
    )
    repo.git.add("data/records.bib")
    repo.git.commit("--no-verify", "-m", "Work on the working copy")

    yield root, base_branch


def test_changed_records_are_counted_by_their_current_state(project) -> None:
    root, base_branch = project
    handler = JSONRPCHandler()
    response = _request(
        handler,
        "get_branch_delta",
        {"project_id": PROJECT_ID, "base_path": str(root), "base_branch": base_branch},
    )
    assert "error" not in response, response.get("error")
    result = response["result"]

    assert result["new_record_count"] == 1
    assert result["delta_by_state"] == {"rev_synthesized": 1}
    assert result["changed_record_count"] == 2
    assert result["changed_by_state"] == {
        "rev_prescreen_excluded": 1,
        "rev_synthesized": 1,
    }
