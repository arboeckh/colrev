#!/usr/bin/env python
"""The app is standalone: no RPC may need (or touch) Docker.

Projects created by colrev's CLI, or by older versions of the app on a machine
where Docker was running, list Docker-backed steps in their settings.json, and
that file is shared through git. The app skips those steps and keeps the file.
"""
from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
from pathlib import Path

import git
import pymupdf
import pytest

import colrev.constants
from colrev.ui_jsonrpc.handler import JSONRPCHandler

PROJECT_ID = "standalone_project"
DOCKER_PDF_PREP = ["colrev.ocrmypdf", "colrev.grobid_tei"]


def _record(record_id: str, title: str, status: str, extra: str = "") -> str:
    return (
        f"@article{{{record_id},\n"
        f"   colrev_origin                 = {{import.bib/{record_id}}},\n"
        f"   colrev_status                 = {{{status}}},\n"
        f"{extra}"
        f"   title                         = {{{title}}},\n"
        "   author                        = {Smith, John},\n"
        "   year                          = {2023},\n"
        "   journal                       = {Journal A},\n"
        "}\n"
    )


def _pdf(title: str) -> bytes:
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), f"{title} Smith John 2023")
    data = doc.tobytes()
    doc.close()
    return data


class TestStandalone:
    @pytest.fixture(autouse=True)
    def setup_project(self, tmp_path, mocker, monkeypatch):
        mocker.patch(
            "colrev.env.environment_manager.EnvironmentManager.get_name_mail_from_git",
            return_value=("Test User", "test@example.com"),
        )
        mocker.patch.object(
            colrev.constants.Filepaths, "REGISTRY_FILE", tmp_path / "reg.json"
        )
        # A machine with a working Docker, as far as project creation can tell:
        # the case that used to write Docker steps into settings.json.
        mocker.patch(
            "colrev.env.docker_manager.DockerManager.check_docker_installed"
        )
        # Any other use of Docker is a failure, also one that is swallowed.
        self.docker = mocker.patch(
            "docker.from_env", side_effect=RuntimeError("Docker was used")
        )
        # Docker steps build their image only outside CI.
        mocker.patch("colrev.utils.in_ci_environment", return_value=False)
        mocker.patch("colrev.process.operation.Operation.conclude")

        monkeypatch.chdir(tmp_path)
        self.base_path = tmp_path
        self.project = tmp_path / PROJECT_ID
        self.handler = JSONRPCHandler()
        assert "error" not in self._call("init_project")
        self.repo = git.Repo(self.project)

    def _call(self, method: str, **params) -> dict:
        return self.handler.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": {
                    "project_id": PROJECT_ID,
                    "base_path": str(self.base_path),
                    **params,
                },
            }
        )

    def _settings(self) -> dict:
        return json.loads((self.project / "settings.json").read_text(encoding="utf-8"))

    def _seed(self, *records: str, data_endpoints: list | None = None) -> None:
        """Commit records, and settings as the CLI or an older app wrote them."""
        settings = self._settings()
        settings["pdf_prep"]["pdf_prep_package_endpoints"] = [
            {"endpoint": e} for e in DOCKER_PDF_PREP
        ]
        settings["data"]["data_package_endpoints"] = data_endpoints or []
        (self.project / "settings.json").write_text(
            json.dumps(settings, indent=4), encoding="utf-8"
        )
        (self.project / "data" / "records.bib").write_text(
            "\n".join(records), encoding="utf-8"
        )
        self.repo.git.add("-A")
        self.repo.git.commit("-m", "Seed", "--no-verify")
        self.seeded_settings = self._settings()

    def _statuses(self) -> dict:
        records = self._call("get_records")["result"]["records"]
        return {r["ID"]: r["colrev_status"] for r in records}

    def _imported(self, record_id: str, title: str) -> str:
        pdf_dir = self.project / "data" / "pdfs"
        pdf_dir.mkdir(parents=True, exist_ok=True)
        (pdf_dir / f"{record_id}.pdf").write_bytes(_pdf(title))
        return _record(
            record_id,
            title,
            "pdf_imported",
            "   colrev_data_provenance        = {file:pdf-get;;},\n"
            f"   file                          = {{data/pdfs/{record_id}.pdf}},\n",
        )

    def test_new_project_has_no_docker_steps(self):
        settings = self._settings()
        assert settings["pdf_prep"]["pdf_prep_package_endpoints"] == []
        assert settings["data"]["data_package_endpoints"] == []

    def test_a_client_cannot_ask_for_a_docker_project(self):
        response = self._call("init_project", project_id="other", light=False)
        assert response["error"]["code"] == -32602
        assert "light" in str(response["error"])

    def test_upload_prepares_the_pdf(self):
        self._seed(_record("R1", "Alpha study", "pdf_needs_manual_retrieval"))

        result = self._call(
            "upload_pdf",
            record_id="R1",
            filename="R1.pdf",
            content=base64.b64encode(_pdf("Alpha study")).decode(),
        )["result"]

        assert result["prep_status"] == "pdf_prepared", result["prep_message"]
        self.docker.assert_not_called()

    def test_pdf_prep_prepares_pdfs_and_keeps_settings(self):
        self._seed(self._imported("R1", "Alpha study"))

        response = self._call("pdf_prep")

        assert "error" not in response, response
        assert self._statuses() == {"R1": "pdf_prepared"}
        self.docker.assert_not_called()
        assert self._settings() == self.seeded_settings
        assert not self.repo.is_dirty()

    def test_pdf_prep_works_on_a_save_after_uploads(self):
        # The PDFs page's sequence: upload one, save, prepare the other.
        self._seed(
            _record("R1", "Alpha study", "pdf_needs_manual_retrieval"),
            self._imported("R2", "Beta study"),
        )
        self._call(
            "upload_pdf",
            record_id="R1",
            filename="R1.pdf",
            content=base64.b64encode(_pdf("Alpha study")).decode(),
        )
        blocked = self._call("pdf_prep")
        assert blocked["error"]["data"] == "CleanRepoRequiredError"

        assert self._call("commit_changes", message="Save")["result"]["committed"]
        assert "error" not in self._call("pdf_prep")
        assert self._statuses() == {"R1": "pdf_prepared", "R2": "pdf_prepared"}

    def test_data_with_only_docker_steps_does_not_synthesize_records(self):
        # colrev marks a record synthesized when *all* data steps are done,
        # which is true of every record once no step is left.
        self._seed(
            _record("R1", "Alpha study", "rev_included"),
            data_endpoints=[{"endpoint": "colrev.paper_md", "version": "0.1"}],
        )

        response = self._call("data")

        assert "error" in response
        assert self._statuses() == {"R1": "rev_included"}
        self.docker.assert_not_called()

    def test_data_without_any_step_does_not_synthesize_records(self):
        self._seed(_record("R1", "Alpha study", "rev_included"))
        assert "error" in self._call("data")
        assert self._statuses() == {"R1": "rev_included"}

    def test_extraction_is_saved_next_to_docker_steps(self):
        self._seed(
            _record("R1", "Alpha study", "rev_included"),
            data_endpoints=[{"endpoint": "colrev.paper_md", "version": "0.1"}],
        )
        configured = self._call(
            "configure_structured_endpoint",
            fields=[{"name": "n", "explanation": "", "data_type": "str"}],
        )
        assert "error" not in configured, configured
        endpoints = [
            e["endpoint"] for e in self._settings()["data"]["data_package_endpoints"]
        ]
        assert endpoints == ["colrev.paper_md", "colrev.structured"]

        saved = self._call("save_data_extraction", record_id="R1", values={"n": "1"})

        assert "error" not in saved, saved
        assert self._statuses() == {"R1": "rev_synthesized"}
        self.docker.assert_not_called()


def test_server_process_cannot_reach_docker(tmp_path: Path):
    """The real server, on a machine whose DOCKER_HOST points somewhere."""
    code = (
        "import docker, docker.errors, colrev.ui_jsonrpc.server as s\n"
        "s.run_stdio_server = lambda: None\n"
        "import sys; sys.argv = ['server']\n"
        "s.main()\n"
        "try:\n"
        "    docker.from_env()\n"
        "except docker.errors.DockerException as e:\n"
        "    print('BLOCKED', e)\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        env={**os.environ, "DOCKER_HOST": "tcp://127.0.0.1:1"},
        check=True,
    )
    assert "BLOCKED" in result.stdout
    assert "disabled://" in result.stdout
