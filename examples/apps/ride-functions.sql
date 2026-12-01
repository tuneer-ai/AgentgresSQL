-- The ride app (examples/apps/ride.sql) as plain SQL function calls: runs in psql or the Studio SQL console, no agentsql-proxy needed.
-- Generated with: agentsql-proxy translate "$(cat examples/apps/ride.sql)"

-- A small ride-hailing app on AgentSQL Apps (phases A and B).

-- Drivers: each person registers themselves; everyone can see who drives
SELECT agentsql.create_entity('driver', '[{"default":"agentsql_app.viewer()","description":"The driver''s login","name":"principal","primary_key":true,"type":"text"},{"name":"name","not_null":true,"type":"text"},{"name":"car","not_null":true,"type":"text"},{"default":true,"name":"available","type":"boolean"}]'::jsonb, 'A driver', 'ride', 'true', 'principal = agentsql_app.viewer()', '{}'::jsonb) AS version;

-- Trips: riders see their own; drivers see theirs, plus open requests
SELECT agentsql.create_entity('trip', '[{"default":"agentsql_app.viewer()","name":"rider","not_null":true,"type":"text"},{"name":"pickup","not_null":true,"type":"text"},{"name":"dropoff","not_null":true,"type":"text"},{"check_in":["requested","accepted","on_trip","completed","cancelled"],"default":"requested","name":"status","type":"text"},{"name":"driver","type":"text"},{"name":"fare","type":"numeric(8,2)"},{"default":"now()","name":"requested_at","type":"timestamptz"}]'::jsonb, 'A ride, from request to drop-off', 'ride', 'rider = agentsql_app.viewer() OR driver = agentsql_app.viewer()
              OR (status = ''requested'' AND EXISTS (SELECT 1 FROM ride.driver d WHERE d.principal = agentsql_app.viewer()))', 'rider = agentsql_app.viewer() OR driver = agentsql_app.viewer()
               OR (status = ''requested'' AND EXISTS (SELECT 1 FROM ride.driver d WHERE d.principal = agentsql_app.viewer()))', '{}'::jsonb) AS version;

-- Riders
SELECT agentsql.create_action('request_ride', 'trip', 'entity', '[{"name":"pickup","type":"string"},{"name":"dropoff","type":"string"}]'::jsonb, 'Request a ride', NULL, '{"op":"insert","set":{"dropoff":":dropoff","pickup":":pickup"}}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version;
SELECT agentsql.create_action('my_trips', 'trip', 'entity', '[{"name":"status","required":false,"type":"string"}]'::jsonb, 'Trips I ride or drive', NULL, '{"descending":true,"filter":{"status":":status"},"limit":50,"op":"list","order_by":"requested_at"}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version;
SELECT agentsql.create_action('cancel_trip', 'trip', 'entity', '[{"name":"id","type":"string"}]'::jsonb, 'Cancel a trip', NULL, '{"op":"update","set":{"status":"cancelled"}}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version;

-- Drivers
SELECT agentsql.create_action('register_driver', 'driver', 'entity', '[{"name":"name","type":"string"},{"name":"car","type":"string"}]'::jsonb, 'Register as a driver', NULL, '{"op":"insert","set":{"car":":car","name":":name"}}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version;
SELECT agentsql.create_action('open_requests', 'trip', 'entity', '[]'::jsonb, 'Rides waiting for a driver', NULL, '{"filter":{"status":"requested"},"limit":50,"op":"list","order_by":"requested_at"}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version;
-- accepting sets the driver to whoever accepts: a SQL action (needs ADMIN to create)
SELECT agentsql.create_action('accept_trip', 'trip', 'sql', '[{"name":"id","type":"string"}]'::jsonb, 'Accept a ride request', 'UPDATE ride.trip SET driver = agentsql_app.viewer(), status = ''accepted''
       WHERE id = :id AND status = ''requested'' AND driver IS NULL RETURNING *', NULL, NULL, 'jsonb_array_length(:result) = 1', NULL, '{"side_effect":"write"}'::jsonb) AS version;
SELECT agentsql.create_action('start_trip', 'trip', 'entity', '[{"name":"id","type":"string"}]'::jsonb, 'Rider picked up', NULL, '{"op":"update","set":{"status":"on_trip"}}'::jsonb, NULL, NULL, NULL, '{}'::jsonb) AS version;
SELECT agentsql.create_action('complete_trip', 'trip', 'entity', '[{"name":"id","type":"string"},{"name":"fare","type":"number"}]'::jsonb, 'Drop-off, with the fare', NULL, '{"op":"update","set":{"fare":":fare","status":"completed"}}'::jsonb, ':fare > 0 AND :fare < 500', NULL, NULL, '{}'::jsonb) AS version;

-- Screens
SELECT agentsql.create_surface('rider_app', '{"data":{"trips":{"action":"my_trips"}},"root":{"children":[{"action":"request_ride","fields":[{"label":"Pickup","name":"pickup"},{"label":"Drop-off","name":"dropoff"}],"submit":"Request ride","title":"Where to?","type":"form"},{"text":"My trips","type":"heading"},{"columns":[{"field":"pickup"},{"field":"dropoff"},{"field":"status"},{"field":"driver"},{"field":"fare"}],"row_actions":[{"action":"cancel_trip","args":{"id":"$row.id"},"confirm":"Cancel this ride?","label":"Cancel"}],"rows":"trips","type":"table"}],"type":"column"},"title":"Ride"}'::jsonb, 'Request rides and follow them', '{}'::jsonb) AS surface;

SELECT agentsql.create_surface('driver_app', '{"data":{"mine":{"action":"my_trips"},"open":{"action":"open_requests"}},"root":{"children":[{"children":[{"label":"Waiting for a driver","rows":"open","type":"stat"},{"action":"register_driver","submit":"Register","title":"Register as a driver","type":"form"}],"type":"row"},{"text":"Ride requests","type":"heading"},{"columns":[{"field":"pickup"},{"field":"dropoff"},{"field":"requested_at","label":"Requested"}],"row_actions":[{"action":"accept_trip","args":{"id":"$row.id"},"label":"Accept","refresh":["open","mine"]}],"rows":"open","type":"table"},{"text":"My trips","type":"heading"},{"columns":[{"field":"pickup"},{"field":"dropoff"},{"field":"rider"},{"field":"status"},{"field":"fare"}],"row_actions":[{"action":"start_trip","args":{"id":"$row.id"},"label":"Picked up"},{"action":"complete_trip","args":{"fare":18,"id":"$row.id"},"label":"Complete ($18)"}],"rows":"mine","type":"table"}],"type":"column"},"title":"Drive"}'::jsonb, 'Take ride requests and complete trips', '{}'::jsonb) AS surface;
