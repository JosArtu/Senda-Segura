// C10: periodic removal of personal data and stale sessions.
export function createRetention({ clock, retentionDays, incidents, auth, audit }) {
  return {
    run(actorId = null) {
      const cutoff = new Date(clock.now() - retentionDays * 24 * 60 * 60_000).toISOString();
      const anonymizedIncidents = incidents.anonymizeClosedBefore(cutoff);
      const purgedSessions = auth.purgeExpiredSessions();
      const result = { cutoff, anonymizedIncidents, purgedSessions };
      audit.record('retention.run', { staffId: actorId, detail: result });
      return result;
    },
  };
}
