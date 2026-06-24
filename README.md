# Corporate Carpooling

Web application for organizing shared employee trips to the office.

## Features

- user registration and authentication;
- driver and passenger modes;
- office markers on Yandex Maps;
- trip creation with destination office, departure point, departure time, and seat count;
- passenger pickup point selection on the map;
- trip search and passenger requests;
- request approval and rejection by drivers;
- route constraints based on available seats, trip status, departure time, duplicate requests, route extension, and pickup time;
- route visualization with estimated distance and time;
- trip history and status tracking;
- driver bonus calculation based on passengers and route extension time.

## Tech Stack

Backend: Python, FastAPI, SQLAlchemy ORM, PostgreSQL, psycopg2.  
Frontend: HTML, CSS, JavaScript, Vue.js, Bootstrap, Yandex Maps JavaScript API, OSRM/OpenStreetMap.

## Environment Variables

```env
DATABASE_URL=postgresql://user:password@host:5432/database
YANDEX_MAPS_API_KEY=api_key
```

## Run

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python -m uvicorn backend.app.main:app --reload
```

## Deploy

The application includes `Procfile` and `railway.json` for deployment.

Start command:

```bash
uvicorn backend.app.main:app --host 0.0.0.0 --port $PORT
```

## Main Scenario

1. Register a driver account.
2. Create a trip with office, departure point, time, and seats.
3. Register a passenger account.
4. Select a pickup point on the map.
5. Send a request to one or more drivers.
6. Approve the request from the driver account.
7. Start and complete the trip.
8. Check trip history and awarded bonuses.
