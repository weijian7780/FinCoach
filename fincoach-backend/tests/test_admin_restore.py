"""After an older version is restored, the text it replaced must not be published by mistake."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.admin.routes import administrator, router
from app.auth import AuthenticatedUser

DOCUMENT = '22222222-2222-4222-8222-222222222222'
GOOD = '33333333-3333-4333-8333-333333333333'
REJECTED = '44444444-4444-4444-8444-444444444444'


class Rows:
    """The few read filters these routes use, applied to plain rows."""

    def __init__(self, rows):
        self.rows, self.single = list(rows), False

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, column, value):
        self.rows = [row for row in self.rows if str(row[column]) == str(value)]
        return self

    def neq(self, column, value):
        self.rows = [row for row in self.rows if str(row[column]) != str(value)]
        return self

    def order(self, column, desc=False):
        self.rows.sort(key=lambda row: str(row[column]), reverse=desc)
        return self

    def limit(self, count):
        self.rows = self.rows[:count]
        return self

    def maybe_single(self):
        self.single = True
        return self

    def execute(self):
        if self.single:
            return SimpleNamespace(data=self.rows[0]) if self.rows else None
        return SimpleNamespace(data=self.rows)


class RestoredVersionTests(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(router)
        app.dependency_overrides[administrator] = lambda: AuthenticatedUser('admin', 'token')
        self.client = TestClient(app)

    def document(self, *actions, public=GOOD, newest_status='ready'):
        """A document with two versions and the administrator's actions on it, oldest first."""
        tables = {
            'knowledge_sources': [dict(id=DOCUMENT, published_revision_id=public, latest_revision_id=REJECTED, archived=False)],
            'knowledge_revisions': [
                dict(id=GOOD, source_id=DOCUMENT, created_at='2026-12-01', status='published' if public == GOOD else 'ready'),
                dict(id=REJECTED, source_id=DOCUMENT, created_at='2026-12-02', status='published' if public == REJECTED else newest_status)],
            'admin_audit_logs': [dict(id=number, action='knowledge.' + action, target_type='knowledge_source', target_id=DOCUMENT)
                                 for number, action in enumerate(actions, 1)],
        }
        return SimpleNamespace(table=lambda name: Rows(tables[name]))

    def is_set_aside(self, database):
        with patch('app.admin.routes.get_supabase', return_value=database):
            response = self.client.get(f'/api/admin/knowledge/{DOCUMENT}')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['latest']['id'], REJECTED)
        return response.json()['rolled_back']

    def act(self, database, action, revision):
        with patch('app.admin.routes.get_supabase', return_value=database), patch('app.admin.routes.admin_rpc', return_value={}) as rpc:
            response = self.client.post(f'/api/admin/knowledge/{DOCUMENT}/actions', json={
                'action': action, 'revision_id': revision, 'expected_revision_id': REJECTED})
        return response, rpc

    def test_newer_text_is_set_aside_after_restoring_an_older_version(self):
        self.assertTrue(self.is_set_aside(self.document('draft', 'publish', 'draft', 'publish', 'restore')))
        self.assertTrue(self.is_set_aside(self.document('publish', 'restore', 'archive')))

    def test_a_normal_update_stays_ready_to_publish(self):
        self.assertFalse(self.is_set_aside(self.document('draft', 'publish', 'draft', 'prepare')))
        self.assertFalse(self.is_set_aside(self.document('publish', 'archive')))
        # New work after the restore is a new decision.
        self.assertFalse(self.is_set_aside(self.document('publish', 'restore', 'draft', 'prepare')))
        self.assertFalse(self.is_set_aside(self.document('publish', 'restore', public=REJECTED)))
        self.assertFalse(self.is_set_aside(self.document('publish', 'restore', newest_status='processing')))

    def test_server_refuses_to_publish_the_set_aside_text_from_an_old_page(self):
        response, rpc = self.act(self.document('publish', 'restore'), 'publish', REJECTED)
        self.assertEqual(response.status_code, 409)
        rpc.assert_not_called()

    def test_normal_publishing_and_a_deliberate_restore_still_work(self):
        for database, action, revision in (
            (self.document('publish', 'draft', 'prepare'), 'publish', REJECTED),
            (self.document('publish', 'restore'), 'restore', REJECTED),
            (self.document('publish', 'restore', 'archive'), 'restore', GOOD),
            (self.document('publish', 'restore'), 'archive', None),
        ):
            with self.subTest(action=action, revision=revision):
                response, rpc = self.act(database, action, revision)
                self.assertEqual(response.status_code, 200)
                rpc.assert_called_once()


if __name__ == '__main__':
    unittest.main()
