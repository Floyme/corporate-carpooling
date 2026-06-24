from math import asin, cos, radians, sin, sqrt

EFFECTIVE_CITY_SPEED_KMH = 14
ROAD_DISTANCE_FACTOR = 1.75
CITY_START_DELAY_MINUTES = 3
MAX_EXTRA_MINUTES = 20
MAX_PICKUP_ETA_MINUTES = 60


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Approximate straight-line distance between two geo points in km."""
    radius_km = 6371.0
    d_lat = radians(lat2 - lat1)
    d_lon = radians(lon2 - lon1)
    a = sin(d_lat / 2) ** 2 + cos(radians(lat1)) * cos(radians(lat2)) * sin(d_lon / 2) ** 2
    return 2 * radius_km * asin(sqrt(a))


def road_distance_km(straight_distance_km: float) -> float:
    """Convert straight-line distance into a rough city-road distance."""
    return straight_distance_km * ROAD_DISTANCE_FACTOR


def estimate_minutes(distance_km: float, include_start_delay: bool = True) -> int:
    minutes = distance_km / EFFECTIVE_CITY_SPEED_KMH * 60
    if include_start_delay:
        minutes += CITY_START_DELAY_MINUTES
    return max(1, round(minutes))


def base_route(origin_lat: float, origin_lon: float, office_lat: float, office_lon: float) -> tuple[float, int]:
    straight_distance = haversine_km(origin_lat, origin_lon, office_lat, office_lon)
    road_distance = road_distance_km(straight_distance)
    return round(road_distance, 1), estimate_minutes(road_distance)


def route_extra_minutes(
    origin_lat: float,
    origin_lon: float,
    pickup_lat: float,
    pickup_lon: float,
    office_lat: float,
    office_lon: float,
) -> int:
    direct = haversine_km(origin_lat, origin_lon, office_lat, office_lon)
    with_pickup = haversine_km(origin_lat, origin_lon, pickup_lat, pickup_lon) + haversine_km(
        pickup_lat, pickup_lon, office_lat, office_lon
    )
    extra_km = max(0, road_distance_km(with_pickup - direct))
    return estimate_minutes(extra_km, include_start_delay=False) if extra_km > 0 else 0


def driver_bonus_for_request(extra_minutes: int) -> int:
    return 50 + max(0, int(extra_minutes or 0)) * 25


def passenger_bonus_multiplier(passenger_count: int) -> float:
    if passenger_count <= 0:
        return 0
    return 1 + max(0, passenger_count - 1) * 0.5


def total_driver_bonus(extra_minutes: list[int]) -> int:
    passenger_count = len(extra_minutes)
    base_points = sum(driver_bonus_for_request(value) for value in extra_minutes)
    return int(base_points * passenger_bonus_multiplier(passenger_count) + 0.5)


def multi_point_route(points: list[tuple[float, float]]) -> tuple[float, int]:
    if len(points) < 2:
        return 0, 0
    distance = 0
    for index in range(1, len(points)):
        distance += road_distance_km(haversine_km(points[index - 1][0], points[index - 1][1], points[index][0], points[index][1]))
    return round(distance, 1), estimate_minutes(distance)


def pickup_eta_minutes(origin_lat: float, origin_lon: float, pickup_lat: float, pickup_lon: float) -> int:
    straight_distance = haversine_km(origin_lat, origin_lon, pickup_lat, pickup_lon)
    road_distance = road_distance_km(straight_distance)
    return estimate_minutes(road_distance)
