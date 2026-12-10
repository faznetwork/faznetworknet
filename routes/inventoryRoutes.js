"use strict";

const express = require("express");
const router = express.Router();
const controller = require("../controllers/inventoryController");
const { requireRole } = require("../middleware/rbac");

const adminOnly = requireRole(["super_admin", "admin"]);
const staffReadable = requireRole(["super_admin", "admin", "staff"]);

router.get("/", staffReadable, controller.list);
router.post("/items", adminOnly, controller.create);
router.put("/items/:id", adminOnly, controller.update);
router.delete("/items/:id", adminOnly, controller.remove);
router.post("/movements", adminOnly, controller.move);

module.exports = router;
