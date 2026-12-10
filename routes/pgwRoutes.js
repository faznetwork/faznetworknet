"use strict";

const express = require("express");
const rateLimiter = require("../middleware/postgresRateLimiter");
const pgwController = require("../controllers/pgwController");

const router = express.Router();

router.get("/public-config", pgwController.getPublicConfig);
router.get("/session/:tranId", rateLimiter.publicPayment, pgwController.getSessionStatus);
router.post("/initiate", rateLimiter.publicPayment, pgwController.initiateCheckout);

// Gateway redirects & IPNs may arrive via GET (bKash, query redirects) or POST (SSLCommerz, aamarpay form-urlencoded)
router.get("/callback/:provider/:outcome", pgwController.handleCallback);
router.post("/callback/:provider/:outcome", pgwController.handleCallback);

module.exports = router;
