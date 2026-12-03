/**
 * A ride-hailing app, as the define_* calls an agent makes (Pingu, with the build-app skill, makes calls
 * like these): drivers and rides with access rules for both sides, actions guarded by state, automatic
 * dispatch to the nearest available driver (claim, then assign), freeing the driver at the end, expiring
 * rides nobody took, and two screens (ride for riders, drive for drivers). No app-specific code.
 * Used by test/apps-build.test.ts and examples/apps/ride-demo.ts.
 */
type Call = { tool: string; args: Record<string, unknown> };
const E = (name: string, description: string, columns: unknown[], more: Record<string, unknown> = {}): Call => ({ tool: 'define_entity', args: { name, description, columns, ...more } });
const A = (name: string, entity: string, op: string, more: Record<string, unknown> = {}): Call => ({ tool: 'define_action', args: { name, description: name.replace(/_/g, ' '), entity, op, ...more } });
const S = (name: string, spec: unknown): Call => ({ tool: 'define_surface', args: { name, description: name, spec } });
const AUTO = (name: string, args: Record<string, unknown>): Call => ({ tool: 'define_automation', args: { name, description: name.replace(/_/g, ' '), ...args } });

export function rideApp(o: { withinKm?: number; expireAfterSeconds?: number } = {}): Call[] {
  const mine = 'owner = agentsql_app.viewer() OR status = \'available\' OR claimed_by = agentsql_app.viewer()';
  const party = 'rider = agentsql_app.viewer() OR driver = agentsql_app.viewer() OR status = \'requested\'';
  return [
    E('driver', 'A driver and where they are', [
      { name: 'owner', type: 'text', required: true, default: 'agentsql_app.viewer()' }, { name: 'name', type: 'text', required: true }, { name: 'vehicle', type: 'text' },
      { name: 'status', type: 'text', default: 'offline', allowed: ['offline', 'available', 'dispatched'] },
      { name: 'lat', type: 'double precision' }, { name: 'lng', type: 'double precision' }, { name: 'claimed_by', type: 'text' }, { name: 'ride_id', type: 'uuid' },
      { name: 'trips', type: 'integer', default: 0, min: 0 }],
      { access: 'custom', who_can_see: 'true', who_can_change: mine }),
    E('ride', 'A ride from a pickup point', [
      { name: 'rider', type: 'text', required: true, default: 'agentsql_app.viewer()' }, { name: 'driver', type: 'text' }, { name: 'driver_id', type: 'uuid' },
      { name: 'pickup_lat', type: 'double precision', required: true }, { name: 'pickup_lng', type: 'double precision', required: true },
      { name: 'dropoff_lat', type: 'double precision' }, { name: 'dropoff_lng', type: 'double precision' },
      { name: 'status', type: 'text', default: 'requested', allowed: ['requested', 'assigned', 'picked_up', 'completed', 'cancelled', 'expired'] },
      { name: 'requested_at', type: 'timestamptz', default: 'now()' },
      { name: 'fare', type: 'numeric', computed: 'round((3 + 1.6 * 111 * sqrt(power(coalesce(dropoff_lat, pickup_lat) - pickup_lat, 2) + power((coalesce(dropoff_lng, pickup_lng) - pickup_lng) * 0.74, 2)))::numeric, 2)' }],
      { access: 'custom', who_can_see: party, who_can_change: party }),
    // drivers
    A('go_online', 'driver', 'insert', { set: { name: ':name', vehicle: ':vehicle', lat: ':lat', lng: ':lng', status: 'available' } }),
    A('move_to', 'driver', 'update', { set: { lat: ':lat', lng: ':lng' } }),
    A('my_driver', 'driver', 'list', { filter: { owner: '$viewer' } }),
    A('nearby_drivers', 'driver', 'list', { filter: { status: 'available' }, near: { lat: ':lat', lng: ':lng', lat_column: 'lat', lng_column: 'lng', within_km: o.withinKm ?? 8 }, limit: 20 }),
    A('claim_nearest_driver', 'driver', 'claim', { filter: { status: 'available' }, near: { lat: ':lat', lng: ':lng', lat_column: 'lat', lng_column: 'lng' },
      set: { status: 'dispatched', claimed_by: '$viewer', ride_id: ':ride_id' } }),
    A('release_driver', 'driver', 'update', { when: { status: 'dispatched' }, set: { status: 'available', claimed_by: null, ride_id: null }, compute: { trips: 'trips + 1' } }),
    // rides
    A('request_ride', 'ride', 'insert', { set: { pickup_lat: ':pickup_lat', pickup_lng: ':pickup_lng', dropoff_lat: ':dropoff_lat', dropoff_lng: ':dropoff_lng' } }),
    A('assign_ride', 'ride', 'update', { when: { status: 'requested' }, set: { status: 'assigned', driver: ':driver', driver_id: ':driver_id' } }),
    A('cancel_ride', 'ride', 'update', { when: { status: 'requested' }, set: { status: 'cancelled' } }),
    A('pick_up', 'ride', 'update', { when: { status: 'assigned', driver: '$viewer' }, set: { status: 'picked_up' } }),
    A('complete_ride', 'ride', 'update', { when: { status: 'picked_up', driver: '$viewer' }, set: { status: 'completed' } }),
    A('expire_ride', 'ride', 'update', { when: { status: 'requested' }, set: { status: 'expired' } }),
    A('my_rides', 'ride', 'list', { order_by: 'requested_at', descending: true }),
    // what happens on its own
    AUTO('dispatch', { entity: 'ride', event: 'insert', match: { status: 'requested' }, action: 'claim_nearest_driver',
      args: { lat: '$row.pickup_lat', lng: '$row.pickup_lng', ride_id: '$row.id' },
      then: { action: 'assign_ride', args: { id: '$row.id', driver: '$result.owner', driver_id: '$result.id' } } }),
    AUTO('free_driver', { entity: 'ride', event: 'update', match: { status: 'completed' }, action: 'release_driver', args: { id: '$row.driver_id' } }),
    AUTO('expire_unassigned', { entity: 'ride', event: 'insert', match: { status: 'requested' }, after_seconds: o.expireAfterSeconds ?? 120, action: 'expire_ride', args: { id: '$row.id' } }),
    // screens
    S('ride', { title: 'Ride', data: { rides: { action: 'my_rides' }, drivers: { action: 'nearby_drivers', args: { lat: 41.8781, lng: -87.6298 } } }, root: { type: 'column', children: [
      { type: 'button', label: 'Request a ride here', action: 'request_ride', args: { pickup_lat: '$here.lat', pickup_lng: '$here.lng' } },
      { type: 'cards', rows: 'rides', title: 'status', fields: [{ field: 'driver' }, { field: 'fare' }, { field: 'requested_at', label: 'Requested' }],
        steps: { field: 'status', steps: ['requested', 'assigned', 'picked_up', 'completed'] },
        row_actions: [{ label: 'Cancel', action: 'cancel_ride', args: { id: '$row.id' }, show_if: { status: 'requested' }, kind: 'danger' }] },
      { type: 'map', rows: 'rides', lat: 'pickup_lat', lng: 'pickup_lng', label: 'status', also: [{ rows: 'drivers', label: 'name', color: 'status' }] }] } }),
    S('drive', { title: 'Drive', data: { me: { action: 'my_driver' }, rides: { action: 'my_rides' } }, root: { type: 'column', children: [
      { type: 'form', title: 'Go online', action: 'go_online', args: { lat: '$here.lat', lng: '$here.lng' }, fields: [{ name: 'name' }, { name: 'vehicle' }], submit: 'Go online here' },
      { type: 'cards', rows: 'me', title: 'name', badge: 'status', fields: [{ field: 'vehicle' }, { field: 'trips' }],
        row_actions: [{ label: 'Update my position', action: 'move_to', args: { id: '$row.id', lat: '$here.lat', lng: '$here.lng' } }] },
      { type: 'cards', rows: 'rides', title: 'rider', badge: 'status', steps: { field: 'status', steps: ['assigned', 'picked_up', 'completed'] },
        row_actions: [{ label: 'Picked up', action: 'pick_up', args: { id: '$row.id' }, show_if: { status: 'assigned' } },
          { label: 'Complete', action: 'complete_ride', args: { id: '$row.id' }, show_if: { status: 'picked_up' } }] },
      { type: 'map', rows: 'me', label: 'name', also: [{ rows: 'rides', lat: 'pickup_lat', lng: 'pickup_lng', label: 'rider' }] }] } }),
  ];
}
