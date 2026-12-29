const dns = require('dns');
require('dotenv').config();

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const http = require('http');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const socketService = require('./services/socketService');

const authRoutes = require('./routes/authRoutes');
const groupRoutes = require('./routes/groupRoutes');
const expenseRoutes = require('./routes/expenseRoutes');
const settlementRoutes = require('./routes/settlementRoutes');
const historyRoutes = require('./routes/historyRoutes');
const adminRoutes = require('./routes/adminRoutes');
const chatRoutes = require('./routes/chatRoutes');
const reportRoutes = require('./routes/reportRoutes');
const tempTripRoutes = require('./routes/tempTripRoutes');
const databaseExplorerRoutes = require('./routes/databaseExplorerRoutes');
const adminRuleRoutes = require('../modules/ai/routes/adminRuleRoutes');
const aiChatRoutes = require('../modules/ai/routes/chat.routes');


const app = express();
const server = http.createServer(app);

// Enable trust proxy for real IP detection behind Vercel/Nginx (1 hop)
app.set('trust proxy', 1);

// Initialize Socket.io
socketService.init(server);

// Set DNS servers for local development only
if (process.env.NODE_ENV !== 'production') {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
}

// Disable mongoose buffering globally for serverless environments
mongoose.set('bufferCommands', false);

// Middleware
// CORS configuration MUST be before other middlewares
app.use(cors({
  origin: function (origin, callback) {
    const allowedOrigins = process.env.FRONTEND_URL 
      ? process.env.FRONTEND_URL.split(',').map(url => url.trim())
      : ['http://localhost:5173', 'https://smartsplitakhlaque.vercel.app'];
      
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, origin || allowedOrigins[0]);
    } else {
      callback(null, false); // Block other origins explicitly
    }
  },
  credentials: true, // Required to send cookies
}));

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginOpenerPolicy: false,
})); // Security headers
app.use(express.json({ limit: '10mb' })); // Reduced from 50mb for security
app.use(express.urlencoded({ limit: '10mb', extended: true }));

app.use(cookieParser());

// Strict Origin Validation (CSRF Protection)
app.use((req, res, next) => {
  const defaultOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:5000',
    'http://127.0.0.1:5000',
    'https://smartsplitakhlaque.vercel.app'
  ];
  const allowedOrigins = process.env.FRONTEND_URL 
    ? process.env.FRONTEND_URL.split(',').map(url => url.trim()).concat(defaultOrigins)
    : defaultOrigins;
  
  const origin = req.headers.origin;
  
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    if (origin && !allowedOrigins.includes(origin) && !origin.startsWith('http://192.168.') && !origin.startsWith('http://10.') && !origin.startsWith('http://172.')) {
      return res.status(403).json({ message: 'CSRF violation: Invalid Origin' });
    }
  }
  next();
});

// Rate Limiting
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP to 1000 requests per windowMs
  message: 'Too many requests from this IP, please try again after 15 minutes',
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', apiLimiter);

// Database connection (Vercel optimized)
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  console.error('Missing MONGODB_URI');
}

// Cache connection for serverless
let cached = global.mongoose;
if (!cached) {
  cached = global.mongoose = { conn: null, promise: null };
}

// Monitor connection events
mongoose.connection.on('connected', () => console.log('Mongoose connected to DB'));
mongoose.connection.on('error', (err) => console.error('Mongoose connection error:', err.message));
mongoose.connection.on('disconnected', () => {
  console.log('Mongoose disconnected');
  cached.conn = null;
  cached.promise = null;
});

async function connectDB() {
  if (cached.conn && mongoose.connection.readyState === 1) return cached.conn;

  if (!cached.promise) {
    const opts = {
      bufferCommands: false,
      serverSelectionTimeoutMS: 15000, 
      connectTimeoutMS: 15000,
    };

    console.log('Attempting to connect to MongoDB...');
    if (!MONGODB_URI) {
      const err = new Error('MONGODB_URI environment variable is missing');
      console.error(err.message);
      throw err;
    }

    // Mask URI for logs
    const maskedUri = MONGODB_URI.replace(/\/\/(.*):(.*)@/, '//***:***@');
    console.log(`Connecting to: ${maskedUri}`);

    cached.promise = mongoose.connect(MONGODB_URI, opts).then((mongoose) => {
      console.log('Successfully connected to MongoDB');
      return mongoose;
    }).catch(err => {
      console.error('MongoDB connection promise rejected:', err.message);
      cached.promise = null;
      throw err;
    });
  }

  try {
    cached.conn = await cached.promise;
  } catch (e) {
    cached.promise = null;
    throw e;
  }

  return cached.conn;
}

// Connect DB before handling requests - MUST BE BEFORE ROUTES
app.use(async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (err) {
    console.error('Database connection error in middleware:', err.message);
    res.status(500).json({ error: 'Database connection failed. Please try again.' });
  }
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/groups', groupRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/settlements', settlementRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/admin/ai', adminRuleRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/temp-trips', tempTripRoutes);
app.use('/api/admin/db', databaseExplorerRoutes);
app.use('/api/ai-chat', aiChatRoutes);

const knowledgeRoutes = require('../modules/ai/routes/knowledge.routes');
app.use('/api/ai/knowledge', knowledgeRoutes);


// ❌ NO app.listen() here for Vercel
// But we need it for local development
const PORT = process.env.PORT || 5000;
if (process.env.NODE_ENV !== 'production') {
  server.listen(PORT, '0.0.0.0', async () => {
    console.log(`Server running on port ${PORT}`);
    try {
      await connectDB();
      
      // Explicitly initialize AI Services after DB connection
      const aliasService = require('../modules/ai/aliases/AliasService');
      const greetingService = require('../modules/ai/greetings/GreetingService');
      const regexService = require('../modules/ai/regex/RegexService');
      
      await aliasService.loadAliases();
      await greetingService.loadGreetings();
      await regexService.loadRules();

      // Auto-restore linked WhatsApp (Baileys) session immediately on server boot
      const { initBaileysIfSaved } = require('./services/baileysWhatsAppService');
      initBaileysIfSaved();
      
    } catch (err) {
      console.error('Initial MongoDB connection or AI Service initialization failed:', err.message);
    }
  });
}

module.exports = app;
// Trigger nodemon restart after adding admin createUser route (2026-11-22)


