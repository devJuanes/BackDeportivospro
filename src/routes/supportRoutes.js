const express = require("express");
const ctrl = require("../controllers/supportTicketController");
const { requireUser } = require("../utils/userAuth");

const router = express.Router();

router.post("/tickets", requireUser, ctrl.createTicket);
router.post("/tickets/:id/notify", requireUser, ctrl.notifyTicket);
router.get("/tickets", requireUser, ctrl.listMyTickets);
router.get("/tickets/:id", requireUser, ctrl.getMyTicket);

module.exports = router;
