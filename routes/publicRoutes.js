const express=require("express");
const controller=require("../controllers/customerController");
const connectionRequestController=require("../controllers/connectionRequestController");
const rateLimiter=require("../middleware/postgresRateLimiter");
const router=express.Router();

router.post("/customer-login",controller.publicCustomerLogin);
router.post("/connection-requests",rateLimiter.publicPayment,connectionRequestController.submitConnectionRequest);
router.get(/^\/invoice\/(.+)\.pdf$/,require("../controllers/publicInvoiceController").downloadPublicInvoicePdf);

module.exports=router;
