import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';

import connectDB from './config/db.js';
import { notFound, errorHandler } from './middleware/errorMiddleware.js';
import { createRateLimiter } from './middleware/rateLimitMiddleware.js';
import routes from './routes/index.js';

// Load env vars
dotenv.config();

// Connect to database
connectDB();

const app = express();

// Security middleware
app.use(helmet());

// Configurable CORS origins
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
    credentials: true,
  })
);

// Request logging
if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
}

// Body parsing with strict payload size bounds
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(cookieParser());

// Configurable API & Auth rate limits (raw /uploads files are never served without auth)
const rateWindowMs = Number.parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10) || 60000;
const apiRateMax = Number.parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '120', 10) || 120;
const authRateMax = Number.parseInt(process.env.RATE_LIMIT_AUTH_MAX_REQUESTS || '30', 10) || 30;

app.use('/api/auth', createRateLimiter({ windowMs: rateWindowMs, max: authRateMax, message: 'Too many authentication attempts. Please try again shortly.' }));
app.use('/api', createRateLimiter({ windowMs: rateWindowMs, max: apiRateMax }));

// API Routes
app.use('/api', routes);

// Error Handling
app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 5000;

if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`Server running in ${process.env.NODE_ENV} mode on port ${PORT}`);
  });
}

export default app;
