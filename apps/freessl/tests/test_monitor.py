import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("monitor", Path(__file__).parents[1] / "deployment/monitor.py")
monitor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(monitor)


class MonitorTest(unittest.TestCase):
    def test_threshold_cooldown_and_recovery(self):
        state, active = {}, {"dns": ("DNS pending", 900)}
        self.assertEqual(monitor.plan(state, active, 1000), ([], []))
        self.assertEqual(monitor.plan(state, active, 1899), ([], []))
        self.assertEqual(monitor.plan(state, active, 1900), (["dns"], []))
        monitor.delivered(state, ["dns"], [], 1900)
        self.assertEqual(monitor.plan(state, active, 1901), ([], []))
        self.assertEqual(monitor.plan(state, active, 1900 + monitor.COOLDOWN), (["dns"], []))
        self.assertEqual(monitor.plan(state, {}, 2000), ([], ["dns"]))
        self.assertEqual(monitor.plan(state, {}, 2001), ([], ["dns"]))
        monitor.delivered(state, [], ["dns"], 2001)
        self.assertEqual(monitor.plan(state, {}, 2002), ([], []))

    def test_transient_failure_does_not_send_recovery(self):
        state = {}
        monitor.plan(state, {"health": ("Unavailable", 120)}, 1000)
        self.assertEqual(monitor.plan(state, {}, 1100), ([], []))
        self.assertEqual(state, {})

    def test_failed_send_remains_due(self):
        state, active = {}, {"health": ("Unavailable", 120)}
        monitor.plan(state, active, 1000)
        self.assertEqual(monitor.plan(state, active, 1120), (["health"], []))
        self.assertEqual(monitor.plan(state, active, 1180), (["health"], []))

    def test_real_metric_conditions(self):
        observed = {"unavailable": False, "metricsUnavailable": False, "diskFreeBytes": 3 * 1024**3,
                    "backupAgeSeconds": 60, "metrics": {"freessl_dns_cleanup_pending": 1, "freessl_jobs_failed": 2}}
        self.assertEqual(set(monitor.conditions(observed)), {"dns_cleanup_pending", "jobs_failed"})
        observed.update(unavailable=True, metricsUnavailable=True, backupAgeSeconds=None, diskFreeBytes=10)
        self.assertTrue({"unavailable", "metrics", "backup", "disk"}.issubset(monitor.conditions(observed)))


if __name__ == "__main__":
    unittest.main()
