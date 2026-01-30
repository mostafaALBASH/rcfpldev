# FPL Backend API

Backend server for FPL Return Consistency application.

## 🚀 Quick Start

### Installation

```bash
cd backend-api
npm install
```

### Run Server

```bash
npm start
```

Server runs on `http://localhost:3001`

## 📡 API Endpoints

### Core Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/bootstrap` | GET | Fetch latest FPL data from official API |
| `/analyze` | GET | Analyze player data and generate metrics |
| `/clubs` | GET | Get list of all clubs |
| `/data-paginate` | GET | Get paginated player data |
| `/data-search` | GET | Search players by name |
| `/data-file` | GET | Download CSV file |
| `/status` | GET | Check bootstrap job status |

### Query Parameters

#### `/data-paginate`
- `page` - Page number (default: 1)
- `limit` - Items per page (default: 10)
- `sortBy` - Sort column (default: points_avg)
- `sortOrder` - asc or desc (default: desc)
- `club` - Filter by club name
- `position` - Filter by position (GKP, DEF, MID, FWD)

#### `/data-search`
- `query` - Search term (player name)
- `page` - Page number
- `limit` - Items per page
- `sortBy` - Sort column
- `sortOrder` - asc or desc

## 📁 Data Files

The server uses the following data structure:

```
backend-api/
├── server.js           # Main server file
├── package.json        # Dependencies
└── data/
    ├── bootstrap.json  # FPL bootstrap data
    ├── metrics_latest.csv  # Latest metrics
    └── players/        # Individual player data
```

## 🔧 Configuration

Edit `server.js` to modify:

- **PORT** - Default: 3001
- **DEFAULTS.delayMs** - API throttle delay (ms)
- **DEFAULTS.concurrency** - Parallel requests
- **DEFAULTS.maxPlayers** - Limit players (0 = all)

## 🎯 Usage Flow

1. **First Run**: Call `/bootstrap` to fetch FPL data
2. **Analyze**: Call `/analyze` to generate metrics
3. **Query Data**: Use `/data-paginate` or `/data-search`

## 🌐 CORS

CORS is enabled for all origins (`*`). Modify `sendJson()` in server.js to restrict origins for production.

## 📊 Metrics Included

- Average points per appearance
- Consistency score (0-100)
- Return rate (5+ points)
- Blank rate (≤2 points)
- Hauls count (10+ points)
- Points volatility (SD)

## 🐛 Troubleshooting

### Port Already in Use
Change PORT in server.js or kill the process:
```bash
# Windows
netstat -ano | findstr :3001
taskkill /PID <process_id> /F
```

### Data Not Loading
1. Ensure `data/` folder exists
2. Run `/bootstrap` endpoint first
3. Then run `/analyze` endpoint

## 📝 Notes

- Data is cached in CSV files for performance
- Bootstrap data refreshes from FPL API on demand
- All metrics calculated from appearances only (minutes > 0)

## 🚀 Deployment

For production deployment:

1. Set NODE_ENV=production
2. Configure proper CORS origin
3. Use process manager (PM2, systemd)
4. Set up reverse proxy (nginx)
5. Enable HTTPS

Example with PM2:
```bash
npm install -g pm2
pm2 start server.js --name fpl-api
pm2 save
pm2 startup
```

---

**Ready to use!** Just run `npm install && npm start`
