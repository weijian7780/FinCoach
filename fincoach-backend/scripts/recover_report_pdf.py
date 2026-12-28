"""Put back one lost report PDF from its owner's own backups. Offline maintenance, run by hand.

    Look only:   python scripts/recover_report_pdf.py --approval "Name, date" --user <id>
    Put back:    python scripts/recover_report_pdf.py --approval "Name, date" --user <id> \
                     --report <id> --log <file> --apply

Not part of the app or the server; nothing imports or schedules it.

- Every use on a real account needs its own approval, also only to look. Nothing connects without it.
- The only thing it can write is the missing PDF, at the path the report already has.
- It cannot change or detach a report, and it cannot delete or overwrite a file. When no valid copy
  exists, it says so, and the report and its link stay as they are.

Exit code: 0 done or nothing missing, 1 stopped, 2 at least one PDF has no valid copy.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from typing import Any, Iterator
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

REPORTS, BACKUPS = 'financial-reports', 'financial-backups'
MAX_PDF_BYTES = 10 * 1024 * 1024  # The app's own limit for a report.
# Backup copies and restored files carry the checksum of their content in their name.
NAMED_COPY = re.compile(r'/\d+-([a-f0-9]{64})\.pdf$')
CHECKSUM = re.compile(r'[a-f0-9]{64}')


class Stop(RuntimeError):
    """Something is not certain, so nothing (more) is done."""


@dataclass(frozen=True)
class Copy:
    bucket: str
    path: str
    checksum: str
    size: int | None = None


@dataclass
class Finding:
    report_id: int
    path: str
    content: bytes | None = None
    source: Copy | None = None
    note: str = ''


class ReportRecovery:
    """Works for one user. `client` is a Supabase client with the service key."""

    def __init__(self, client: Any, user_id: str):
        self.client = client
        self.user_id = str(UUID(user_id))
        self._copies: tuple[list[tuple[str, Copy]], list[Copy], int] | None = None
        self._restored: list[Copy] | None = None

    # ---- reading

    @staticmethod
    def _rows(query: Any) -> list[dict]:
        try:
            return query.execute().data
        except Exception as error:
            raise Stop(f'The records could not be read ({type(error).__name__}).') from error

    def _own_path(self, path: Any) -> bool:
        return isinstance(path, str) and path.startswith(f'{self.user_id}/') and '\\' not in path \
            and not any(part in ('', '.', '..') for part in path.split('/'))

    def _download(self, bucket: str, path: str) -> bytes | None:
        """None only when Storage clearly says that the file does not exist."""
        try:
            return bytes(self.client.storage.from_(bucket).download(path))
        except Exception as error:
            status, message = str(getattr(error, 'status', '')), str(getattr(error, 'message', ''))
            if status == '404' and 'object not found' in message.lower():
                return None
            raise Stop(f'{bucket}/{path} could not be read ({type(error).__name__}).') from error

    def _list(self, bucket: str, folder: str) -> Iterator[str]:
        offset = 0
        while True:
            try:
                page = self.client.storage.from_(bucket).list(folder, {'limit': 100, 'offset': offset})
            except Exception as error:
                raise Stop(f'{bucket}/{folder} could not be listed ({type(error).__name__}).') from error
            if not page:
                return
            offset += len(page)
            yield from (entry['name'] for entry in page)

    def reports(self, report_id: int | None = None) -> list[dict]:
        query = self.client.table('reports').select('id,user_id,storage_path').eq('user_id', self.user_id)
        if report_id is not None:
            query = query.eq('id', report_id)
        rows = self._rows(query.order('id'))
        if any(row['user_id'] != self.user_id for row in rows):
            raise Stop('The server returned a report of another account.')
        if report_id is not None and len(rows) != 1:
            raise Stop(f'This account has no report {report_id}.')
        return rows

    def is_missing(self, path: str) -> bool:
        folder, name = path.rsplit('/', 1)
        return name not in self._list(REPORTS, folder) and self._download(REPORTS, path) is None

    # ---- finding a copy

    def _attachments(self, backup: dict) -> list[tuple[str, Copy]] | None:
        """The report PDFs this backup lists, or None when its list is missing or not genuine."""
        content = self._download(BACKUPS, backup['storage_path']) if self._own_path(backup['storage_path']) else None
        if content is None or sha256(content).hexdigest() != backup['checksum_sha256'] \
                or backup['file_size_bytes'] not in (None, len(content)):
            return None
        try:
            document = json.loads(content)
            if document['schemaVersion'] != 2 or document['userId'] != self.user_id:
                return None
            listed = [entry for entry in document['attachments'] if entry['bucket'] == REPORTS]
            for entry in listed:
                if not self._own_path(entry['path']) or not self._own_path(entry['backupPath']) \
                        or not entry['backupPath'].startswith(f"{self.user_id}/assets/{backup['id']}/") \
                        or not CHECKSUM.fullmatch(entry['checksumSha256']):
                    return None
            return [(entry['path'], Copy(BACKUPS, entry['backupPath'], entry['checksumSha256'], entry['size'])) for entry in listed]
        except (KeyError, TypeError, ValueError):
            return None

    def _named(self, bucket: str, paths: Iterator[str]) -> list[Copy]:
        return [Copy(bucket, path, match.group(1)) for path in paths if (match := NAMED_COPY.search(path))]

    def copies(self) -> tuple[list[tuple[str, Copy]], list[Copy], int]:
        """All copies that backups list, copies in backups without a usable list, and their number."""
        if self._copies is None:
            backups = self._rows(
                self.client.table('backups').select('id,user_id,storage_path,checksum_sha256,file_size_bytes')
                .eq('user_id', self.user_id).eq('status', 'completed').eq('schema_version', 2)
                .order('created_at', desc=True))
            listed: list[tuple[str, Copy]] = []
            unlisted: list[Copy] = []
            unusable = 0
            for backup in backups:
                if backup['user_id'] != self.user_id:
                    raise Stop('The server returned a backup of another account.')
                attachments = self._attachments(backup)
                if attachments is not None:
                    listed += attachments
                    continue
                folder = f"{self.user_id}/assets/{UUID(str(backup['id']))}"
                found = self._named(BACKUPS, (f'{folder}/{name}' for name in self._list(BACKUPS, folder)))
                unlisted += found
                unusable += bool(found)
            self._copies = listed, unlisted, unusable
        return self._copies

    def restored(self) -> list[Copy]:
        """PDFs that earlier restores left: restored/<backup>/<attempt>/<file>."""
        if self._restored is None:
            folders = [f'{self.user_id}/restored']
            for _ in range(3):
                folders = [f'{folder}/{name}' for folder in folders for name in self._list(REPORTS, folder)]
            self._restored = self._named(REPORTS, iter(folders))
        return self._restored

    def find(self, report: dict) -> Finding | None:
        """None when the PDF is not missing."""
        finding = Finding(report['id'], report['storage_path'])
        if not self._own_path(finding.path) or not finding.path.endswith('.pdf'):
            raise Stop(f'Report {finding.report_id} has no valid PDF path.')
        if not self.is_missing(finding.path):
            return None
        listed, unlisted, unusable = self.copies()
        # Only a verified list, or the name a restore gave the file, tells what its content must be.
        checksums = {copy.checksum for path, copy in listed if path == finding.path}
        if finding.path.startswith(f'{self.user_id}/restored/') and (own := NAMED_COPY.search(finding.path)):
            checksums.add(own.group(1))
        if not checksums:
            finding.note = 'No backup lists this PDF.' + (
                f' {unusable} backup(s) hold PDFs but have no usable list, so nothing can be proven.' if unusable else '')
            return finding
        candidates = [copy for _, copy in listed] + unlisted + [copy for copy in self.restored() if copy.path != finding.path]
        damaged = 0
        for copy in dict.fromkeys(copy for copy in candidates if copy.checksum in checksums):
            content = self._download(copy.bucket, copy.path)
            if content is None:
                continue
            if self._is_valid(content, copy):
                finding.content, finding.source = content, copy
                return finding
            damaged += 1
        finding.note = f'{damaged} copy or copies found, but none is valid.' if damaged else 'The copies that backups list are gone too.'
        return finding

    @staticmethod
    def _is_valid(content: bytes, copy: Copy) -> bool:
        return copy.size in (None, len(content)) and len(content) <= MAX_PDF_BYTES \
            and sha256(content).hexdigest() == copy.checksum and b'%PDF-' in content[:1024]

    # ---- the one write

    def put_back(self, finding: Finding) -> None:
        if finding.content is None or finding.source is None:
            raise Stop('There is no valid copy to put back.')
        # The look before this may be old, so the report and its path are read again.
        if self.reports(finding.report_id)[0]['storage_path'] != finding.path:
            raise Stop('The report changed meanwhile. Nothing was written.')
        if not self.is_missing(finding.path):
            raise Stop('The PDF is back already. Nothing was written.')
        failure: Exception | None = None
        try:
            self.client.storage.from_(REPORTS).upload(
                finding.path, finding.content, {'content-type': 'application/pdf', 'upsert': 'false'})
        except Exception as error:  # The upload may have arrived although its reply was lost.
            failure = error
        try:
            stored = self._download(REPORTS, finding.path)
        except Stop as error:
            raise Stop('The upload could not be checked. Look again without --apply to see whether the PDF is there.') from error
        if stored != finding.content:
            raise Stop('The PDF could not be put back, or another file is there now. Nothing was overwritten.') from failure


def connect() -> Any:
    from app.supabase_client import get_supabase
    return get_supabase()


def main(arguments: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Put back a lost report PDF from its owner\'s backups.')
    parser.add_argument('--approval', required=True, help='who approved this use, and when')
    parser.add_argument('--user', required=True, type=lambda value: str(UUID(value)))
    parser.add_argument('--report', type=int)
    parser.add_argument('--log', type=Path, help='file that gets one line for every PDF put back')
    parser.add_argument('--apply', action='store_true', help='put the PDF back; without this it only looks')
    options = parser.parse_args(arguments)
    if not options.approval.strip():
        parser.error('--approval must say who approved this use')
    if options.apply and (options.report is None or options.log is None):
        parser.error('--apply needs one --report and a --log file')

    without_copy = 0
    try:
        recovery = ReportRecovery(connect(), options.user)
        for report in recovery.reports(options.report):
            if report['storage_path'] is None:
                continue
            finding = recovery.find(report)
            if finding is None:
                if options.report is not None:
                    print(f"Report {report['id']}: the PDF is there, nothing to do.")
                continue
            if finding.source is None:
                without_copy += 1
                print(f'Report {finding.report_id}: missing, no valid copy. {finding.note} The report and its link stay as they are.')
                continue
            print(f'Report {finding.report_id}: missing, valid copy found in {finding.source.bucket}/{finding.source.path}.')
            if not options.apply:
                continue
            # Opened first: without a log nothing is written at all.
            with options.log.open('a', encoding='utf-8') as log:
                recovery.put_back(finding)
                print(f'Report {finding.report_id}: put back and checked.')
                log.write(json.dumps({
                    'time': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'approval': options.approval.strip(),
                    'user': options.user, 'report': finding.report_id, 'path': finding.path,
                    'from': f'{finding.source.bucket}/{finding.source.path}', 'sha256': finding.source.checksum,
                }) + '\n')
    except Stop as reason:
        print(f'Stopped: {reason}', file=sys.stderr)
        return 1
    return 2 if without_copy else 0


if __name__ == '__main__':
    raise SystemExit(main())
