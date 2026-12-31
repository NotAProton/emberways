/** Where the site is published. Canonical links, the sitemap and previews need it. */
export const ORIGIN = "https://emberways.sarasw.at";

export interface Place {
  slug: string;
  name: string;
  region: string;
  lat: number;
  lon: number;
  pop: number;
}

/**
 * Cities with a page of their own at /in/<slug>. Kept to places people know: search
 * covers every other town, and thousands of near-identical pages would help nobody.
 */
const TABLE: [slug: string, name: string, region: string, lat: number, lon: number, pop: number][] = [
  ["chicago", "Chicago", "Illinois, United States", 41.8781, -87.6298, 2664452],
  ["rome", "Rome", "Italy", 41.8933, 12.4829, 2318895],
  ["tokyo", "Tokyo", "Japan", 35.6895, 139.6917, 9733276],
  ["london", "London", "United Kingdom", 51.5085, -0.1257, 8961989],
  ["paris", "Paris", "France", 48.8534, 2.3488, 2138551],
  ["new-york", "New York", "United States", 40.7143, -74.006, 8804190],
  ["los-angeles", "Los Angeles", "California, United States", 34.0522, -118.2437, 3820914],
  ["san-francisco", "San Francisco", "California, United States", 37.7749, -122.4194, 827526],
  ["boston", "Boston", "Massachusetts, United States", 42.3584, -71.0598, 653833],
  ["seattle", "Seattle", "Washington, United States", 47.6062, -122.3321, 780995],
  ["philadelphia", "Philadelphia", "Pennsylvania, United States", 39.9524, -75.1636, 1573916],
  ["washington-dc", "Washington, DC", "United States", 38.8951, -77.0364, 689545],
  ["houston", "Houston", "Texas, United States", 29.7633, -95.3633, 2314157],
  ["denver", "Denver", "Colorado, United States", 39.7392, -104.9847, 729019],
  ["new-orleans", "New Orleans", "Louisiana, United States", 29.9547, -90.0751, 362701],
  ["toronto", "Toronto", "Ontario, Canada", 43.6533, -79.3839, 2794356],
  ["montreal", "Montréal", "Quebec, Canada", 45.5088, -73.5878, 1762949],
  ["vancouver", "Vancouver", "British Columbia, Canada", 49.2497, -123.1193, 662248],
  ["mexico-city", "Mexico City", "Mexico", 19.4285, -99.1277, 12294193],
  ["buenos-aires", "Buenos Aires", "Argentina", -34.6131, -58.3772, 2891082],
  ["sao-paulo", "São Paulo", "Brazil", -23.5475, -46.6361, 12400232],
  ["rio-de-janeiro", "Rio de Janeiro", "Brazil", -22.9064, -43.1822, 6747815],
  ["bogota", "Bogotá", "Colombia", 4.6097, -74.0817, 7674366],
  ["lima", "Lima", "Peru", -12.0432, -77.0282, 7737002],
  ["santiago", "Santiago", "Chile", -33.4569, -70.6483, 4837295],
  ["dublin", "Dublin", "Ireland", 53.3331, -6.2489, 1024027],
  ["edinburgh", "Edinburgh", "United Kingdom", 55.9521, -3.1965, 514990],
  ["manchester", "Manchester", "United Kingdom", 53.4809, -2.2374, 568996],
  ["amsterdam", "Amsterdam", "Netherlands", 52.374, 4.8897, 741636],
  ["brussels", "Brussels", "Belgium", 50.8505, 4.3488, 1019022],
  ["berlin", "Berlin", "Germany", 52.5244, 13.4105, 3426354],
  ["hamburg", "Hamburg", "Germany", 53.5507, 9.993, 1973896],
  ["munich", "Munich", "Germany", 48.1374, 11.5755, 1505005],
  ["vienna", "Vienna", "Austria", 48.2085, 16.3721, 1691468],
  ["prague", "Prague", "Czechia", 50.088, 14.4208, 1165581],
  ["budapest", "Budapest", "Hungary", 47.4984, 19.0404, 1741041],
  ["warsaw", "Warsaw", "Poland", 52.2298, 21.0118, 1702139],
  ["krakow", "Kraków", "Poland", 50.0614, 19.9366, 816614],
  ["copenhagen", "Copenhagen", "Denmark", 55.6759, 12.5655, 1153615],
  ["stockholm", "Stockholm", "Sweden", 59.3294, 18.0687, 1515017],
  ["oslo", "Oslo", "Norway", 59.9127, 10.7461, 1082575],
  ["helsinki", "Helsinki", "Finland", 60.1695, 24.9354, 658864],
  ["lisbon", "Lisbon", "Portugal", 38.7251, -9.1498, 517802],
  ["madrid", "Madrid", "Spain", 40.4165, -3.7026, 3255944],
  ["barcelona", "Barcelona", "Spain", 41.3888, 2.159, 1686208],
  ["milan", "Milan", "Italy", 45.4643, 9.1895, 1371498],
  ["naples", "Naples", "Italy", 40.8522, 14.2681, 909048],
  ["florence", "Florence", "Italy", 43.7792, 11.2463, 367150],
  ["athens", "Athens", "Greece", 37.9838, 23.7278, 664046],
  ["istanbul", "Istanbul", "Turkey", 41.0138, 28.9497, 15701602],
  ["cairo", "Cairo", "Egypt", 30.0626, 31.2497, 9606916],
  ["marrakesh", "Marrakesh", "Morocco", 31.6342, -7.9999, 995871],
  ["lagos", "Lagos", "Nigeria", 6.4541, 3.3947, 15388000],
  ["nairobi", "Nairobi", "Kenya", -1.2833, 36.8167, 4397073],
  ["cape-town", "Cape Town", "South Africa", -33.9258, 18.4232, 4772846],
  ["johannesburg", "Johannesburg", "South Africa", -26.2023, 28.0436, 9418183],
  ["dubai", "Dubai", "United Arab Emirates", 25.2048, 55.2708, 3790000],
  ["tel-aviv", "Tel Aviv", "Israel", 32.0809, 34.7806, 432892],
  ["mumbai", "Mumbai", "India", 19.0728, 72.8826, 12691836],
  ["delhi", "Delhi", "India", 28.6519, 77.2315, 11034555],
  ["bengaluru", "Bengaluru", "India", 12.9719, 77.5937, 8495492],
  ["kolkata", "Kolkata", "India", 22.5626, 88.363, 4631392],
  ["hyderabad", "Hyderabad", "India", 17.384, 78.4564, 6993262],
  ["chennai", "Chennai", "India", 13.0878, 80.2785, 4681087],
  ["pune", "Pune", "India", 18.5196, 73.8554, 3124458],
  ["kathmandu", "Kathmandu", "Nepal", 27.7017, 85.3206, 1442271],
  ["bangkok", "Bangkok", "Thailand", 13.754, 100.5014, 5104476],
  ["singapore", "Singapore", "", 1.2897, 103.8501, 5638700],
  ["kuala-lumpur", "Kuala Lumpur", "Malaysia", 3.1412, 101.6865, 1453975],
  ["jakarta", "Jakarta", "Indonesia", -6.2146, 106.8451, 8540121],
  ["manila", "Manila", "Philippines", 14.6042, 120.9822, 1600000],
  ["ho-chi-minh-city", "Ho Chi Minh City", "Vietnam", 10.823, 106.6296, 14002598],
  ["hanoi", "Hanoi", "Vietnam", 21.0245, 105.8412, 8053663],
  ["hong-kong", "Hong Kong", "", 22.2783, 114.1747, 7396076],
  ["taipei", "Taipei", "Taiwan", 25.0531, 121.5264, 7871900],
  ["seoul", "Seoul", "South Korea", 37.566, 126.9784, 10349312],
  ["osaka", "Osaka", "Japan", 34.6938, 135.5011, 2753862],
  ["kyoto", "Kyoto", "Japan", 35.0211, 135.7538, 1463723],
  ["beijing", "Beijing", "China", 39.9075, 116.3972, 18960744],
  ["shanghai", "Shanghai", "China", 31.2222, 121.4581, 24874500],
  ["sydney", "Sydney", "Australia", -33.8678, 151.2073, 5638830],
  ["melbourne", "Melbourne", "Australia", -37.814, 144.9633, 5435590],
  ["auckland", "Auckland", "New Zealand", -36.8485, 174.7635, 1547200],
  ["adelaide", "Adelaide", "South Australia, Australia", -34.9287, 138.5986, 1469163],
];

export const PLACES: Place[] = TABLE.map(([slug, name, region, lat, lon, pop]) => ({ slug, name, region, lat, lon, pop }));
export const placeBySlug = new Map(PLACES.map((p) => [p.slug, p]));
