#!/usr/bin/env python
"""PDF prep on a machine that has no ``~/.colrev`` yet.

The engine creates that directory when a project is *created* (it registers
it), and otherwise assumes it: the cover-page and last-page steps create their
own directory in it without creating it. A machine that only ever cloned
projects (a new colleague's, an agentixxx preview) does not have it.
"""
from __future__ import annotations

import base64
import json

import git
import pymupdf
import pytest

from colrev.constants import Filepaths
from colrev.ui_jsonrpc.handler import JSONRPCHandler

PROJECT_ID = "cloned_project"
COVERPAGE = "colrev.remove_coverpage"
LASTPAGE = "colrev.remove_last_page"
COVER_TEXT = (
    "Discussions, stats, and author profiles for this publication at: "
    "https://www.researchgate.net/publication/1"
)


def _pdf(*pages: str) -> bytes:
    doc = pymupdf.open()
    for text in pages:
        doc.new_page().insert_textbox((36, 36, 560, 800), text, fontsize=8)
    data = doc.tobytes()
    doc.close()
    return data


class TestFreshHome:
    @pytest.fixture(autouse=True)
    def setup_project(self, tmp_path, mocker, monkeypatch):
        mocker.patch(
            "colrev.env.environment_manager.EnvironmentManager.get_name_mail_from_git",
            return_value=("Test User", "test@example.com"),
        )
        mocker.patch("colrev.utils.in_ci_environment", return_value=False)
        mocker.patch.object(Filepaths, "REGISTRY_FILE", tmp_path / "reg.json")
        self.env_dir = tmp_path / "home" / ".colrev"
        self.env_dir.parent.mkdir()
        mocker.patch.object(Filepaths, "LOCAL_ENVIRONMENT_DIR", self.env_dir)
        mocker.patch.object(Filepaths, "COVERPAGES", self.env_dir / ".coverpages")
        mocker.patch.object(Filepaths, "LASTPAGES", self.env_dir / ".lastpages")

        monkeypatch.chdir(tmp_path)
        self.base_path = tmp_path
        self.project = tmp_path / PROJECT_ID
        self.handler = JSONRPCHandler()
        assert "error" not in self._call("init_project")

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

    def _seed(self, endpoint: str, status: str, extra: str = "") -> None:
        settings_path = self.project / "settings.json"
        settings = json.loads(settings_path.read_text(encoding="utf-8"))
        settings["pdf_prep"]["pdf_prep_package_endpoints"] = [{"endpoint": endpoint}]
        settings_path.write_text(json.dumps(settings, indent=4), encoding="utf-8")
        (self.project / "data" / "records.bib").write_text(
            "@article{R1,\n"
            "   colrev_origin                 = {import.bib/R1},\n"
            f"   colrev_status                 = {{{status}}},\n"
            f"{extra}"
            "   title                         = {Study R1},\n"
            "   author                        = {Smith, John},\n"
            "   year                          = {2023},\n"
            "   journal                       = {Journal A},\n"
            "}\n",
            encoding="utf-8",
        )
        repo = git.Repo(self.project)
        repo.git.add("-A")
        repo.git.commit("-m", "Seed", "--no-verify")
        repo.close()

    def _seed_imported(self, endpoint: str, *pages: str) -> None:
        pdf_dir = self.project / "data" / "pdfs"
        pdf_dir.mkdir(parents=True, exist_ok=True)
        (pdf_dir / "R1.pdf").write_bytes(_pdf(*pages))
        self._seed(
            endpoint,
            "pdf_imported",
            "   colrev_data_provenance        = {file:pdf-get;;},\n"
            "   file                          = {data/pdfs/R1.pdf},\n",
        )

    def _status(self) -> str:
        return self._call("get_records")["result"]["records"][0]["colrev_status"]

    @pytest.mark.parametrize("endpoint", [COVERPAGE, LASTPAGE])
    def test_pdf_prep(self, endpoint):
        self._seed_imported(endpoint, "Study R1 Smith John 2023")
        assert not self.env_dir.exists()

        response = self._call("pdf_prep")

        assert "error" not in response, response
        assert self._status() == "pdf_prepared"

    def test_pdf_prep_keeps_the_removed_cover_page(self):
        self._seed_imported(COVERPAGE, COVER_TEXT, "Study R1 Smith John 2023")
        assert not self.env_dir.exists()

        response = self._call("pdf_prep")

        assert "error" not in response, response
        assert (self.env_dir / ".coverpages" / "R1.pdf").is_file()
        with pymupdf.open(self.project / "data" / "pdfs" / "R1.pdf") as doc:
            assert doc.page_count == 1

    def test_upload(self):
        self._seed(COVERPAGE, "pdf_needs_manual_retrieval")
        assert not self.env_dir.exists()

        result = self._call(
            "upload_pdf",
            record_id="R1",
            filename="R1.pdf",
            content=base64.b64encode(_pdf("Study R1 Smith John 2023")).decode(),
        )["result"]

        assert result["prep_status"] == "pdf_prepared", result["prep_message"]
