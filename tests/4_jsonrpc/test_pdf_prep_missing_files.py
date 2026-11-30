#!/usr/bin/env python
"""pdf_prep on a clone that has the records but not the PDFs.

PDFs are gitignored, so a colleague's clone lists them without having them. The
engine skips a record whose file is missing and reports success; the RPC must
not pass that on as "completed".
"""
from __future__ import annotations

import git
import pymupdf
import pytest

import colrev.constants
from colrev.ui_jsonrpc.error_handler import COLREV_INVALID_STATE
from colrev.ui_jsonrpc.handler import JSONRPCHandler

PROJECT_ID = "cloned_project"


def _record(record_id: str) -> str:
    return (
        f"@article{{{record_id},\n"
        f"   colrev_origin                 = {{import.bib/{record_id}}},\n"
        "   colrev_status                 = {pdf_imported},\n"
        "   colrev_data_provenance        = {file:pdf-get;;},\n"
        f"   file                          = {{data/pdfs/{record_id}.pdf}},\n"
        f"   title                         = {{Study {record_id}}},\n"
        "   author                        = {Smith, John},\n"
        "   year                          = {2023},\n"
        "   journal                       = {Journal A},\n"
        "}\n"
    )


class TestMissingFiles:
    @pytest.fixture(autouse=True)
    def setup_project(self, tmp_path, mocker, monkeypatch):
        mocker.patch(
            "colrev.env.environment_manager.EnvironmentManager.get_name_mail_from_git",
            return_value=("Test User", "test@example.com"),
        )
        mocker.patch.object(
            colrev.constants.Filepaths, "REGISTRY_FILE", tmp_path / "reg.json"
        )
        mocker.patch("colrev.utils.in_ci_environment", return_value=False)
        monkeypatch.chdir(tmp_path)
        self.base_path = tmp_path
        self.handler = JSONRPCHandler()
        self._call("init_project")
        self.project = tmp_path / PROJECT_ID
        self.repo = git.Repo(self.project)
        (self.project / "data" / "records.bib").write_text(
            _record("R1") + "\n" + _record("R2"), encoding="utf-8"
        )
        self.repo.git.add("-A")
        self.repo.git.commit("-m", "Seed", "--no-verify")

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

    def _statuses(self) -> dict:
        records = self._call("get_records")["result"]["records"]
        return {r["ID"]: r["colrev_status"] for r in records}

    def _write_pdf(self, record_id: str) -> None:
        pdf_dir = self.project / "data" / "pdfs"
        pdf_dir.mkdir(parents=True, exist_ok=True)
        doc = pymupdf.open()
        doc.new_page().insert_text((72, 72), f"Study {record_id} Smith John 2023")
        doc.save(str(pdf_dir / f"{record_id}.pdf"))
        doc.close()

    def test_no_pdf_here_is_an_error_that_says_what_to_do(self):
        response = self._call("pdf_prep")

        assert response["error"]["code"] == COLREV_INVALID_STATE
        message = response["error"]["message"]
        assert "2 PDFs" in message
        assert "Export PDFs" in message and "Import PDFs" in message
        assert self._statuses() == {"R1": "pdf_imported", "R2": "pdf_imported"}

    def test_prepares_the_pdfs_that_are_here_and_names_the_others(self):
        self._write_pdf("R1")

        result = self._call("pdf_prep")["result"]

        assert result["details"]["missing_pdfs"] == ["R2"]
        assert self._statuses() == {"R1": "pdf_prepared", "R2": "pdf_imported"}

    def test_nothing_missing(self):
        self._write_pdf("R1")
        self._write_pdf("R2")

        result = self._call("pdf_prep")["result"]

        assert result["details"]["missing_pdfs"] == []
        assert self._statuses() == {"R1": "pdf_prepared", "R2": "pdf_prepared"}

    def test_restoring_the_files_gets_past_the_error(self):
        import base64

        assert "error" in self._call("pdf_prep")
        for record_id in ("R1", "R2"):
            self._write_pdf(record_id)
            path = self.project / "data" / "pdfs" / f"{record_id}.pdf"
            content = base64.b64encode(path.read_bytes()).decode()
            path.unlink()
            self._call("restore_pdf_file", record_id=record_id, content=content)

        assert "error" not in self._call("pdf_prep")
        assert self._statuses() == {"R1": "pdf_prepared", "R2": "pdf_prepared"}

    def test_a_plain_pdf_is_matched_to_the_record_that_misses_it(self):
        import base64

        self._write_pdf("R1")
        content = base64.b64encode(
            (self.project / "data/pdfs/R1.pdf").read_bytes()
        ).decode()

        def match(filename: str, **params) -> str | None:
            result = self._call(
                "match_pdf_to_records", filename=filename, content=content, **params
            )["result"]
            return (result["best_match"] or {}).get("record_id")

        # R2 is linked but not here; R1 is here, so it needs no file.
        assert match("R2.pdf", missing_files=True) == "R2"
        assert match("R1.pdf", missing_files=True) is None
        # Uploading to records that need a PDF is unaffected.
        assert match("R2.pdf") is None
