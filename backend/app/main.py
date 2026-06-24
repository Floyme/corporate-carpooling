import os
from datetime import datetime, timedelta
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from .auth import create_token, get_current_user, hash_password, verify_password
from .database import Base, engine, get_db
from .models import Office, RideRequest, Trip, User
from .utils import MAX_EXTRA_MINUTES, MAX_PICKUP_ETA_MINUTES, base_route, haversine_km, multi_point_route, pickup_eta_minutes, route_extra_minutes, total_driver_bonus

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = PROJECT_ROOT / "frontend"

app = FastAPI(title="Corporate Carpooling", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class RegisterIn(BaseModel):
    full_name: str = Field(min_length=2, max_length=120)
    username: str = Field(min_length=3, max_length=50)
    email: EmailStr
    password: str = Field(min_length=4, max_length=100)


class LoginIn(BaseModel):
    identifier: str = Field(min_length=2, max_length=255)
    password: str


class TripCreateIn(BaseModel):
    office_id: int
    origin_address: str = Field(min_length=2, max_length=255)
    origin_lat: float
    origin_lon: float
    departure_time: datetime
    total_seats: int = Field(ge=1, le=6)
    distance_km: float | None = None
    estimated_minutes: int | None = None


class RideRequestIn(BaseModel):
    pickup_address: str = Field(min_length=2, max_length=255)
    pickup_lat: float
    pickup_lon: float
    extra_minutes: int | None = None
    route_distance_km: float | None = None
    route_estimated_minutes: int | None = None
    pickup_eta_minutes: int | None = None


class RequestDecisionIn(BaseModel):
    status: Literal["approved", "declined"]


def seed_offices(db: Session) -> None:
    office_data = [
        {"name": "ИТМО, Кронверкский", "address": "Кронверкский проспект, 49", "lat": 59.9569, "lon": 30.3090},
        {"name": "ИТМО, Ломоносова", "address": "ул. Ломоносова, 9", "lat": 59.9274, "lon": 30.3322},
        {"name": "ИТМО, Гривцова", "address": "пер. Гривцова, 14-16", "lat": 59.9281, "lon": 30.3149},
        {"name": "Офис компании, Петроградская", "address": "Большой проспект П.С., 74", "lat": 59.9665, "lon": 30.3115},
    ]
    for item in office_data:
        office = db.query(Office).filter(Office.name == item["name"]).first()
        if office is None:
            db.add(Office(**item))
        else:
            office.address = item["address"]
            office.lat = item["lat"]
            office.lon = item["lon"]
    db.commit()


@app.on_event("startup")
def startup() -> None:
    Base.metadata.create_all(bind=engine)
    db = next(get_db())
    try:
        seed_offices(db)
    finally:
        db.close()


def user_to_dict(user: User) -> dict:
    return {"id": user.id, "full_name": user.full_name, "username": user.username, "email": user.email, "bonus_points": user.bonus_points}


def office_to_dict(office: Office) -> dict:
    return {"id": office.id, "name": office.name, "address": office.address, "lat": office.lat, "lon": office.lon}


def request_to_dict(req: RideRequest) -> dict:
    return {
        "id": req.id,
        "trip_id": req.trip_id,
        "passenger": user_to_dict(req.passenger),
        "pickup_address": req.pickup_address,
        "pickup_lat": req.pickup_lat,
        "pickup_lon": req.pickup_lon,
        "status": req.status,
        "extra_minutes": req.extra_minutes,
        "route_distance_km": req.route_distance_km,
        "route_estimated_minutes": req.route_estimated_minutes,
        "pickup_eta_minutes": req.pickup_eta_minutes,
        "created_at": req.created_at.isoformat(),
    }


def trip_to_dict(trip: Trip, include_requests: bool = False, request_statuses: set[str] | None = None) -> dict:
    data = {
        "id": trip.id,
        "driver": user_to_dict(trip.driver),
        "office": office_to_dict(trip.office),
        "origin_address": trip.origin_address,
        "origin_lat": trip.origin_lat,
        "origin_lon": trip.origin_lon,
        "departure_time": trip.departure_time.isoformat(),
        "total_seats": trip.total_seats,
        "available_seats": trip.available_seats,
        "booked_seats": max(0, trip.total_seats - trip.available_seats),
        "distance_km": trip.distance_km,
        "estimated_minutes": trip.estimated_minutes,
        "status": trip.status,
        "bonus_points_awarded": trip.bonus_points_awarded or 0,
        "started_at": trip.started_at.isoformat() if trip.started_at else None,
        "completed_at": trip.completed_at.isoformat() if trip.completed_at else None,
        "created_at": trip.created_at.isoformat(),
    }
    if include_requests:
        requests = trip.requests
        if request_statuses is not None:
            requests = [req for req in requests if req.status in request_statuses]
        data["requests"] = [request_to_dict(req) for req in requests]
    return data


def ordered_approved_requests(trip: Trip) -> list[RideRequest]:
    remaining = [req for req in trip.requests if req.status == "approved"]
    ordered: list[RideRequest] = []
    current_lat = trip.origin_lat
    current_lon = trip.origin_lon
    while remaining:
        best_index = min(
            range(len(remaining)),
            key=lambda idx: haversine_km(current_lat, current_lon, remaining[idx].pickup_lat, remaining[idx].pickup_lon),
        )
        req = remaining.pop(best_index)
        ordered.append(req)
        current_lat = req.pickup_lat
        current_lon = req.pickup_lon
    return ordered


def recalculate_trip_metrics(trip: Trip) -> None:
    approved = ordered_approved_requests(trip)
    points = [(trip.origin_lat, trip.origin_lon)]
    points.extend((req.pickup_lat, req.pickup_lon) for req in approved)
    points.append((trip.office.lat, trip.office.lon))
    distance_km, minutes = multi_point_route(points)
    trip.distance_km = distance_km
    trip.estimated_minutes = minutes


def trip_bonus_points(trip: Trip) -> int:
    approved = [req for req in trip.requests if req.status == "approved"]
    return total_driver_bonus([req.extra_minutes for req in approved])


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok"}

@app.get("/api/config")
def public_config() -> dict:
    return {"yandex_maps_api_key": os.getenv("YANDEX_MAPS_API_KEY", "")}




@app.post("/api/register")
def register(payload: RegisterIn, db: Session = Depends(get_db)) -> dict:
    username = payload.username.strip().lower()
    existing_email = db.query(User).filter(User.email == payload.email.lower()).first()
    if existing_email:
        raise HTTPException(status_code=400, detail="Пользователь с такой почтой уже существует")
    existing_username = db.query(User).filter(User.username == username).first()
    if existing_username:
        raise HTTPException(status_code=400, detail="Пользователь с таким логином уже существует")
    user = User(full_name=payload.full_name.strip(), username=username, email=payload.email.lower(), password_hash=hash_password(payload.password))
    db.add(user)
    db.commit()
    db.refresh(user)
    token = create_token(db, user)
    return {"token": token, "user": user_to_dict(user)}


@app.post("/api/login")
def login(payload: LoginIn, db: Session = Depends(get_db)) -> dict:
    identifier = payload.identifier.strip().lower()
    user = db.query(User).filter(or_(User.email == identifier, User.username == identifier)).first()
    if not user or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Неверный email/логин или пароль")
    token = create_token(db, user)
    return {"token": token, "user": user_to_dict(user)}


@app.get("/api/me")
def me(current_user: User = Depends(get_current_user)) -> dict:
    return user_to_dict(current_user)


@app.get("/api/offices")
def list_offices(db: Session = Depends(get_db)) -> list[dict]:
    return [office_to_dict(o) for o in db.query(Office).order_by(Office.id).all()]


@app.post("/api/trips")
def create_trip(payload: TripCreateIn, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> dict:
    office = db.get(Office, payload.office_id)
    if not office:
        raise HTTPException(status_code=404, detail="Офис не найден")
    if payload.departure_time < datetime.now() - timedelta(minutes=5):
        raise HTTPException(status_code=400, detail="Время выезда не может быть в прошлом")
    distance_km, minutes = base_route(payload.origin_lat, payload.origin_lon, office.lat, office.lon)
    if payload.distance_km is not None and payload.distance_km > 0:
        distance_km = round(payload.distance_km, 1)
    if payload.estimated_minutes is not None and payload.estimated_minutes > 0:
        minutes = payload.estimated_minutes

    trip = Trip(
        driver_id=current_user.id,
        office_id=office.id,
        origin_address=payload.origin_address.strip(),
        origin_lat=payload.origin_lat,
        origin_lon=payload.origin_lon,
        departure_time=payload.departure_time,
        total_seats=payload.total_seats,
        available_seats=payload.total_seats,
        distance_km=distance_km,
        estimated_minutes=minutes,
    )
    db.add(trip)
    db.commit()
    trip = db.query(Trip).options(joinedload(Trip.driver), joinedload(Trip.office)).get(trip.id)
    return trip_to_dict(trip)


@app.get("/api/trips")
def list_trips(office_id: int | None = None, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> list[dict]:
    query = (
        db.query(Trip)
        .options(joinedload(Trip.driver), joinedload(Trip.office), joinedload(Trip.requests).joinedload(RideRequest.passenger))
        .filter(Trip.status == "open")
        .filter(Trip.available_seats > 0)
    )
    query = query.filter(Trip.departure_time >= datetime.now() - timedelta(hours=2))
    if office_id:
        query = query.filter(Trip.office_id == office_id)
    trips = query.order_by(Trip.departure_time.asc()).all()
    return [trip_to_dict(t, include_requests=True, request_statuses={"approved"}) for t in trips]


@app.get("/api/my-trips")
def my_trips(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> list[dict]:
    trips = (
        db.query(Trip)
        .options(joinedload(Trip.driver), joinedload(Trip.office), joinedload(Trip.requests).joinedload(RideRequest.passenger))
        .filter(Trip.driver_id == current_user.id)
        .order_by(Trip.departure_time.desc())
        .all()
    )
    return [trip_to_dict(t, include_requests=True) for t in trips]


@app.get("/api/my-requests")
def my_requests(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> list[dict]:
    requests = (
        db.query(RideRequest)
        .options(
            joinedload(RideRequest.passenger),
            joinedload(RideRequest.trip).joinedload(Trip.driver),
            joinedload(RideRequest.trip).joinedload(Trip.office),
        )
        .filter(RideRequest.passenger_id == current_user.id)
        .order_by(RideRequest.created_at.desc())
        .all()
    )
    result = []
    for req in requests:
        item = request_to_dict(req)
        item["trip"] = trip_to_dict(req.trip, include_requests=True, request_statuses={"approved"})
        result.append(item)
    return result


@app.post("/api/trips/{trip_id}/requests")
def create_request(
    trip_id: int,
    payload: RideRequestIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    trip = db.query(Trip).options(joinedload(Trip.office), joinedload(Trip.driver)).get(trip_id)
    if not trip:
        raise HTTPException(status_code=404, detail="Поездка не найдена")
    if trip.driver_id == current_user.id:
        raise HTTPException(status_code=400, detail="Водитель не может присоединиться к своей поездке")
    if trip.status != "open" or trip.available_seats <= 0:
        raise HTTPException(status_code=400, detail="В этой поездке больше нет свободных мест")
    if trip.departure_time < datetime.now():
        raise HTTPException(status_code=400, detail="Нельзя присоединиться к уже начавшейся поездке")

    driver_conflict = (
        db.query(Trip)
        .filter(Trip.driver_id == current_user.id)
        .filter(Trip.status == "open")
        .filter(Trip.departure_time >= trip.departure_time - timedelta(hours=2))
        .filter(Trip.departure_time <= trip.departure_time + timedelta(hours=2))
        .first()
    )
    if driver_conflict:
        raise HTTPException(
            status_code=400,
            detail="Вы уже являетесь водителем другой открытой поездки примерно в это время",
        )

    duplicate = db.query(RideRequest).filter(RideRequest.trip_id == trip.id, RideRequest.passenger_id == current_user.id).first()
    if duplicate:
        if duplicate.status in {"declined", "cancelled"}:
            db.delete(duplicate)
            db.flush()
        else:
            raise HTTPException(status_code=400, detail="Вы уже отправляли заявку на эту поездку")
    fallback_extra_minutes = route_extra_minutes(
        trip.origin_lat,
        trip.origin_lon,
        payload.pickup_lat,
        payload.pickup_lon,
        trip.office.lat,
        trip.office.lon,
    )
    extra_minutes = payload.extra_minutes if payload.extra_minutes is not None else fallback_extra_minutes
    pickup_eta = payload.pickup_eta_minutes or pickup_eta_minutes(trip.origin_lat, trip.origin_lon, payload.pickup_lat, payload.pickup_lon)
    if pickup_eta > MAX_PICKUP_ETA_MINUTES:
        raise HTTPException(
            status_code=400,
            detail=f"Точка посадки слишком далеко от старта: водитель будет ехать до неё около {pickup_eta} мин. Максимум: {MAX_PICKUP_ETA_MINUTES} мин.",
        )
    if extra_minutes > MAX_EXTRA_MINUTES:
        raise HTTPException(
            status_code=400,
            detail=f"Точка посадки слишком сильно увеличивает маршрут: +{extra_minutes} мин. Максимум: +{MAX_EXTRA_MINUTES} мин.",
        )
    req = RideRequest(
        trip_id=trip.id,
        passenger_id=current_user.id,
        pickup_address=payload.pickup_address.strip(),
        pickup_lat=payload.pickup_lat,
        pickup_lon=payload.pickup_lon,
        extra_minutes=extra_minutes,
        route_distance_km=payload.route_distance_km or 0,
        route_estimated_minutes=payload.route_estimated_minutes or 0,
        pickup_eta_minutes=pickup_eta,
    )
    db.add(req)
    db.commit()
    req = db.query(RideRequest).options(joinedload(RideRequest.passenger)).get(req.id)
    return request_to_dict(req)


@app.patch("/api/requests/{request_id}")
def decide_request(
    request_id: int,
    payload: RequestDecisionIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    req = (
        db.query(RideRequest)
        .options(joinedload(RideRequest.passenger), joinedload(RideRequest.trip).joinedload(Trip.driver), joinedload(RideRequest.trip).joinedload(Trip.office))
        .get(request_id)
    )
    if not req:
        raise HTTPException(status_code=404, detail="Заявка не найдена")
    trip = req.trip
    if trip.driver_id != current_user.id:
        raise HTTPException(status_code=403, detail="Только водитель может обработать эту заявку")
    if req.status != "pending":
        raise HTTPException(status_code=400, detail="Эта заявка уже обработана")
    if payload.status == "approved":
        if trip.available_seats <= 0:
            raise HTTPException(status_code=400, detail="Свободных мест уже нет")
        existing_approved = (
            db.query(RideRequest)
            .join(Trip, RideRequest.trip_id == Trip.id)
            .filter(RideRequest.passenger_id == req.passenger_id)
            .filter(RideRequest.id != req.id)
            .filter(RideRequest.status == "approved")
            .filter(Trip.status.in_(["open", "closed", "started"]))
            .first()
        )
        if existing_approved:
            raise HTTPException(status_code=400, detail="Пассажир уже принят в другую активную поездку")
        req.status = "approved"
        trip.available_seats -= 1
        other_pending = (
            db.query(RideRequest)
            .join(Trip, RideRequest.trip_id == Trip.id)
            .filter(RideRequest.passenger_id == req.passenger_id)
            .filter(RideRequest.id != req.id)
            .filter(RideRequest.status == "pending")
            .filter(Trip.status == "open")
            .all()
        )
        for other in other_pending:
            other.status = "cancelled"
        recalculate_trip_metrics(trip)
        if trip.available_seats == 0:
            trip.status = "closed"
    else:
        req.status = "declined"
    db.commit()
    db.refresh(req)
    return request_to_dict(req)


@app.post("/api/requests/{request_id}/cancel")
def cancel_request(
    request_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> dict:
    req = (
        db.query(RideRequest)
        .options(joinedload(RideRequest.passenger), joinedload(RideRequest.trip).joinedload(Trip.driver), joinedload(RideRequest.trip).joinedload(Trip.office))
        .get(request_id)
    )
    if not req:
        raise HTTPException(status_code=404, detail="Заявка не найдена")
    if req.passenger_id != current_user.id:
        raise HTTPException(status_code=403, detail="Отменить заявку может только пассажир, который её отправил")
    if req.trip.departure_time < datetime.now():
        raise HTTPException(status_code=400, detail="Нельзя отменить заявку после начала поездки")
    if req.status == "pending":
        db.delete(req)
        db.commit()
        return {"status": "deleted"}
    if req.status == "approved":
        trip = req.trip
        req.status = "cancelled"
        trip.available_seats = min(trip.total_seats, trip.available_seats + 1)
        if trip.status == "closed" and trip.departure_time >= datetime.now():
            trip.status = "open"
        recalculate_trip_metrics(trip)
        db.commit()
        db.refresh(req)
        return request_to_dict(req)
    if req.status in {"declined", "cancelled"}:
        return request_to_dict(req)
    raise HTTPException(status_code=400, detail="Эту заявку нельзя отменить")




@app.post("/api/trips/{trip_id}/start")
def start_trip(trip_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> dict:
    trip = db.query(Trip).options(joinedload(Trip.driver), joinedload(Trip.office), joinedload(Trip.requests).joinedload(RideRequest.passenger)).get(trip_id)
    if not trip:
        raise HTTPException(status_code=404, detail="Поездка не найдена")
    if trip.driver_id != current_user.id:
        raise HTTPException(status_code=403, detail="Запустить поездку может только водитель")
    if trip.status not in {"open", "closed"}:
        raise HTTPException(status_code=400, detail="Эту поездку нельзя запустить")
    trip.status = "started"
    trip.started_at = datetime.utcnow()
    db.commit()
    db.refresh(trip)
    return trip_to_dict(trip, include_requests=True)


@app.post("/api/trips/{trip_id}/complete")
def complete_trip(trip_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> dict:
    trip = db.query(Trip).options(joinedload(Trip.driver), joinedload(Trip.office), joinedload(Trip.requests).joinedload(RideRequest.passenger)).get(trip_id)
    if not trip:
        raise HTTPException(status_code=404, detail="Поездка не найдена")
    if trip.driver_id != current_user.id:
        raise HTTPException(status_code=403, detail="Завершить поездку может только водитель")
    if trip.status == "completed":
        return trip_to_dict(trip, include_requests=True)
    bonus = trip_bonus_points(trip)
    trip.status = "completed"
    trip.completed_at = datetime.utcnow()
    trip.bonus_points_awarded = bonus
    current_user.bonus_points += bonus
    db.commit()
    db.refresh(trip)
    return trip_to_dict(trip, include_requests=True)

@app.post("/api/trips/{trip_id}/close")
def close_trip(trip_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)) -> dict:
    trip = db.get(Trip, trip_id)
    if not trip:
        raise HTTPException(status_code=404, detail="Поездка не найдена")
    if trip.driver_id != current_user.id:
        raise HTTPException(status_code=403, detail="Закрыть поездку может только водитель")
    if trip.status == "completed":
        raise HTTPException(status_code=400, detail="Завершённую поездку нельзя закрыть")
    trip.status = "cancelled"
    trip.available_seats = trip.total_seats
    for req in trip.requests:
        if req.status in {"pending", "approved"}:
            req.status = "cancelled"
    db.commit()
    return {"status": "cancelled"}


app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")
