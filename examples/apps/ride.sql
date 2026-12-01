-- A small ride-hailing app on AgentSQL Apps (phases A and B). Run through agentsql-proxy (native SQL).

-- Drivers: each person registers themselves; everyone can see who drives
CREATE ENTITY driver (
  principal text PRIMARY KEY DEFAULT agentsql_app.viewer() DESCRIPTION 'The driver''s login',
  name      text NOT NULL,
  car       text NOT NULL,
  available boolean DEFAULT true
)
DESCRIPTION 'A driver' IN SCHEMA ride
WITH POLICY (READ USING (true), WRITE USING (principal = agentsql_app.viewer()));

-- Trips: riders see their own; drivers see theirs, plus open requests
CREATE ENTITY trip (
  rider     text NOT NULL DEFAULT agentsql_app.viewer(),
  pickup    text NOT NULL,
  dropoff   text NOT NULL,
  status    text DEFAULT 'requested' CHECK IN ('requested', 'accepted', 'on_trip', 'completed', 'cancelled'),
  driver    text,
  fare      numeric(8,2),
  requested_at timestamptz DEFAULT now()
)
DESCRIPTION 'A ride, from request to drop-off' IN SCHEMA ride
WITH POLICY (
  READ USING (rider = agentsql_app.viewer() OR driver = agentsql_app.viewer()
              OR (status = 'requested' AND EXISTS (SELECT 1 FROM ride.driver d WHERE d.principal = agentsql_app.viewer()))),
  WRITE USING (rider = agentsql_app.viewer() OR driver = agentsql_app.viewer()
               OR (status = 'requested' AND EXISTS (SELECT 1 FROM ride.driver d WHERE d.principal = agentsql_app.viewer())))
);

-- Riders
CREATE ACTION request_ride ON trip PARAMS (pickup text, dropoff text) DESCRIPTION 'Request a ride'
  INSERT SET (pickup = :pickup, dropoff = :dropoff);
CREATE ACTION my_trips ON trip PARAMS (status text OPTIONAL) DESCRIPTION 'Trips I ride or drive'
  LIST WHERE (status = :status) ORDER BY requested_at DESC LIMIT 50;
CREATE ACTION cancel_trip ON trip PARAMS (id uuid) DESCRIPTION 'Cancel a trip'
  UPDATE SET (status = 'cancelled');

-- Drivers
CREATE ACTION register_driver ON driver PARAMS (name text, car text) DESCRIPTION 'Register as a driver'
  INSERT SET (name = :name, car = :car);
CREATE ACTION open_requests ON trip DESCRIPTION 'Rides waiting for a driver'
  LIST WHERE (status = 'requested') ORDER BY requested_at LIMIT 50;
-- accepting sets the driver to whoever accepts: a SQL action (needs ADMIN to create)
CREATE ACTION accept_trip ON trip PARAMS (id uuid) DESCRIPTION 'Accept a ride request'
  AS $$UPDATE ride.trip SET driver = agentsql_app.viewer(), status = 'accepted'
       WHERE id = :id AND status = 'requested' AND driver IS NULL RETURNING *$$
  ENSURES (jsonb_array_length(:result) = 1)
  WITH (side_effect = write);
CREATE ACTION start_trip ON trip PARAMS (id uuid) DESCRIPTION 'Rider picked up'
  UPDATE SET (status = 'on_trip');
CREATE ACTION complete_trip ON trip PARAMS (id uuid, fare numeric) DESCRIPTION 'Drop-off, with the fare'
  UPDATE SET (status = 'completed', fare = :fare)
  REQUIRES (:fare > 0 AND :fare < 500);

-- Screens
CREATE SURFACE rider_app DESCRIPTION 'Request rides and follow them' AS $${
  "title": "Ride",
  "data": { "trips": { "action": "my_trips" } },
  "root": { "type": "column", "children": [
    { "type": "form", "title": "Where to?", "action": "request_ride",
      "fields": [{ "name": "pickup", "label": "Pickup" }, { "name": "dropoff", "label": "Drop-off" }], "submit": "Request ride" },
    { "type": "heading", "text": "My trips" },
    { "type": "table", "rows": "trips",
      "columns": [{ "field": "pickup" }, { "field": "dropoff" }, { "field": "status" }, { "field": "driver" }, { "field": "fare" }],
      "row_actions": [{ "label": "Cancel", "action": "cancel_trip", "args": { "id": "$row.id" }, "confirm": "Cancel this ride?" }] }
  ] }
}$$;

CREATE SURFACE driver_app DESCRIPTION 'Take ride requests and complete trips' AS $${
  "title": "Drive",
  "data": { "open": { "action": "open_requests" }, "mine": { "action": "my_trips" } },
  "root": { "type": "column", "children": [
    { "type": "row", "children": [
      { "type": "stat", "label": "Waiting for a driver", "rows": "open" },
      { "type": "form", "title": "Register as a driver", "action": "register_driver", "submit": "Register" } ] },
    { "type": "heading", "text": "Ride requests" },
    { "type": "table", "rows": "open", "columns": [{ "field": "pickup" }, { "field": "dropoff" }, { "field": "requested_at", "label": "Requested" }],
      "row_actions": [{ "label": "Accept", "action": "accept_trip", "args": { "id": "$row.id" }, "refresh": ["open", "mine"] }] },
    { "type": "heading", "text": "My trips" },
    { "type": "table", "rows": "mine", "columns": [{ "field": "pickup" }, { "field": "dropoff" }, { "field": "rider" }, { "field": "status" }, { "field": "fare" }],
      "row_actions": [{ "label": "Picked up", "action": "start_trip", "args": { "id": "$row.id" } },
                      { "label": "Complete ($18)", "action": "complete_trip", "args": { "id": "$row.id", "fare": 18 } }] }
  ] }
}$$;
