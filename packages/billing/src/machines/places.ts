/**
 * D#6 (M4): the servers that take a place of a licence, as SQL, for the licence row named `licence` in the outer query. A place is taken by each server made under the licence (or under the one it
 * replaces, 1281) until it is deleted. One whose create failed and left nothing at Hetzner takes none; one nobody can say that of (`cleanup_failed`) does. A server the person set up themselves takes
 * one from the moment its installation number is recorded (1285), and keeps it. The create gate, the installation route and the checkout's double-press check all count with this, so they can't come
 * to differ.
 */
export const licencePlacesUsedSql = (licence: string): string =>
  `((SELECT count(*)::int FROM managed_servers s WHERE s.account_id = ${licence}.account_id AND s.licence_id IN (${licence}.id, ${licence}.replaces_id) AND s.status <> 'deleted'
      AND NOT (s.status = 'failed' AND s.provider_server_id IS NULL AND s.failure_code IS DISTINCT FROM 'cleanup_failed'))
    + (SELECT count(*)::int FROM machine_licence_installations i WHERE i.account_id = ${licence}.account_id AND i.licence_id IN (${licence}.id, ${licence}.replaces_id)))`;
