from datetime import datetime
from sqlalchemy import Column, DateTime, Float, ForeignKey, Integer, String, UniqueConstraint
from sqlalchemy.orm import relationship
from .database import Base


class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    full_name = Column(String(120), nullable=False)
    username = Column(String(50), nullable=False, unique=True, index=True)
    email = Column(String(255), nullable=False, unique=True, index=True)
    password_hash = Column(String(255), nullable=False)
    bonus_points = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    trips = relationship("Trip", back_populates="driver", cascade="all, delete-orphan")
    requests = relationship("RideRequest", back_populates="passenger", cascade="all, delete-orphan")


class AuthToken(Base):
    __tablename__ = "auth_tokens"

    token = Column(String(64), primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    user = relationship("User")


class Office(Base):
    __tablename__ = "offices"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(120), nullable=False)
    address = Column(String(255), nullable=False)
    lat = Column(Float, nullable=False)
    lon = Column(Float, nullable=False)

    trips = relationship("Trip", back_populates="office")


class Trip(Base):
    __tablename__ = "trips"

    id = Column(Integer, primary_key=True, index=True)
    driver_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    office_id = Column(Integer, ForeignKey("offices.id"), nullable=False)
    origin_address = Column(String(255), nullable=False)
    origin_lat = Column(Float, nullable=False)
    origin_lon = Column(Float, nullable=False)
    departure_time = Column(DateTime, nullable=False)
    total_seats = Column(Integer, nullable=False)
    available_seats = Column(Integer, nullable=False)
    distance_km = Column(Float, nullable=False, default=0)
    estimated_minutes = Column(Integer, nullable=False, default=0)
    status = Column(String(20), nullable=False, default="open")
    bonus_points_awarded = Column(Integer, nullable=False, default=0)
    started_at = Column(DateTime, nullable=True)
    completed_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    driver = relationship("User", back_populates="trips")
    office = relationship("Office", back_populates="trips")
    requests = relationship("RideRequest", back_populates="trip", cascade="all, delete-orphan")


class RideRequest(Base):
    __tablename__ = "ride_requests"
    __table_args__ = (
        UniqueConstraint("trip_id", "passenger_id", name="uq_trip_passenger"),
    )

    id = Column(Integer, primary_key=True, index=True)
    trip_id = Column(Integer, ForeignKey("trips.id"), nullable=False)
    passenger_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    pickup_address = Column(String(255), nullable=False)
    pickup_lat = Column(Float, nullable=False)
    pickup_lon = Column(Float, nullable=False)
    status = Column(String(20), nullable=False, default="pending")  # pending / approved / declined
    extra_minutes = Column(Integer, nullable=False, default=0)
    route_distance_km = Column(Float, nullable=False, default=0)
    route_estimated_minutes = Column(Integer, nullable=False, default=0)
    pickup_eta_minutes = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, nullable=False, default=datetime.utcnow)

    trip = relationship("Trip", back_populates="requests")
    passenger = relationship("User", back_populates="requests")
