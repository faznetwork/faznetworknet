const express=require("express");
const controller=require("../controllers/customerController");
const connectionRequestController=require("../controllers/connectionRequestController");
const router=express.Router();

router.post("/customer-login",controller.publicCustomerLogin);
router.post("/connection-requests",connectionRequestController.submitConnectionRequest);
router.get(/^\/invoice\/(.+)\.pdf$/,require("../controllers/publicInvoiceController").downloadPublicInvoicePdf);

module.exports=router;
