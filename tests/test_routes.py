"""The route table of the plugin."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.routes import register_routes


class FakeRoutes:
    """Collects the routes instead of attaching them to a server."""

    def __init__(self):
        self.paths = []

    def _add(self, method, path):
        def decorator(func):
            self.paths.append((method, path))
            return func

        return decorator

    def get(self, path):
        return self._add("GET", path)

    def post(self, path):
        return self._add("POST", path)

    def delete(self, path):
        return self._add("DELETE", path)


class FakeStore:
    def health(self):
        return {"ok": True}


def _table():
    routes = FakeRoutes()
    register_routes(routes, FakeStore())
    return set(routes.paths)


def test_the_duration_routes_are_still_there():
    table = _table()
    assert ("GET", "/rh_queue/health") in table
    assert ("POST", "/rh_queue/record") in table
    assert ("GET", "/rh_queue/history") in table


def test_the_policy_routes_are_registered():
    table = _table()
    assert ("GET", "/rh_queue/policy") in table
    assert ("POST", "/rh_queue/policy") in table
    assert ("GET", "/rh_queue/policy/precheck") in table


def test_the_power_routes_are_registered():
    table = _table()
    assert ("POST", "/rh_queue/power/submit") in table
    assert ("GET", "/rh_queue/power/status") in table
    assert ("POST", "/rh_queue/power/restore") in table
