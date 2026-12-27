const crypto = require("crypto");

const express = require("express");
const Razorpay = require("razorpay");

const { cleanText, config } = require("../config");
const { requireAdminUser, requireAuthenticatedUser } = require("../middleware/requireAuth");
const {
    requirePaymentConfigured,
    requireRazorpayConfigured
} = require("../middleware/requireConfig");
const {
    getDesignById,
    isPaidDesign
} = require("../services/designService");
const {
    findExistingPurchase,
    savePaymentRecord,
    savePurchaseRecord
} = require("../services/purchaseService");
const { activatePremiumMembership, ensureUserProfile } = require("../services/userService");
const { listPlans } = require("../services/planService");
const { asyncHandler, createHttpError } = require("../utils/http");

const router = express.Router();

router.get("/plans", asyncHandler(async function (_req, res) {
    const plans = await listPlans();

    res.json({
        success: true,
        plans: plans
    });
}));

router.post("/test/create-order", requireRazorpayConfigured, requireAuthenticatedUser, requireAdminUser, asyncHandler(async function (req, res) {
    const description = cleanText(req.body && req.body.description) || "AJartivo Razorpay Test Payment";
    const customerName = cleanText(req.body && req.body.customer_name);
    const customerEmail = cleanText(req.body && req.body.customer_email).toLowerCase();
    const amountInRupees = Number(req.body && req.body.amount);
    const amountInPaise = Math.round(amountInRupees * 100);

    if (!Number.isFinite(amountInRupees) || amountInRupees <= 0) {
        throw createHttpError(400, "Valid amount is required.");
    }

    if (!Number.isFinite(amountInPaise) || amountInPaise < 100) {
        throw createHttpError(400, "Minimum test amount is Rs. 1.");
    }

    const razorpay = getRazorpayClient();
    const order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: "INR",
        receipt: buildTestReceipt(),
        notes: {
            mode: "standalone_test",
            customer_name: customerName.slice(0, 60),
            customer_email: customerEmail.slice(0, 80),
            description: description.slice(0, 100)
        }
    });

    res.json({
        success: true,
        key: config.razorpay.keyId,
        order_id: cleanText(order && order.id),
        amount: Number(order && order.amount || 0),
        currency: cleanText(order && order.currency) || "INR",
        description: description,
        customer_name: customerName,
        customer_email: customerEmail
    });
}));

router.post("/test/verify-payment", requireRazorpayConfigured, requireAuthenticatedUser, requireAdminUser, asyncHandler(async function (req, res) {
    const orderId = cleanText(req.body && req.body.razorpay_order_id);
    const paymentId = cleanText(req.body && req.body.razorpay_payment_id);
    const signature = cleanText(req.body && req.body.razorpay_signature);

    if (!orderId || !paymentId || !signature) {
        throw createHttpError(400, "Missing required payment fields.");
    }

    verifySignature(orderId, paymentId, signature);

    const razorpay = getRazorpayClient();
    const [razorpayOrder, razorpayPayment] = await Promise.all([
        razorpay.orders.fetch(orderId),
        razorpay.payments.fetch(paymentId)
    ]);

    if (!razorpayOrder || !razorpayPayment) {
        throw createHttpError(400, "Unable to verify payment details.");
    }

    if (cleanText(razorpayPayment.order_id) !== orderId) {
        throw createHttpError(400, "Payment order mismatch.");
    }

    if (Number(razorpayPayment.amount || 0) !== Number(razorpayOrder.amount || 0) ||
        cleanText(razorpayPayment.currency).toUpperCase() !== "INR" ||
        cleanText(razorpayOrder.currency).toUpperCase() !== "INR") {
        throw createHttpError(400, "Test payment amount or currency mismatch.");
    }

    const finalizedPayment = await capturePaymentIfNeeded(razorpay, razorpayPayment, Number(razorpayOrder.amount || 0));
    if (!isSuccessfulPayment(finalizedPayment)) {
        throw createHttpError(400, "Payment is not successful.");
    }

    res.json({
        success: true,
        test_mode: true,
        order_id: cleanText(razorpayOrder && razorpayOrder.id),
        payment_id: cleanText(finalizedPayment && finalizedPayment.id),
        amount: Number(finalizedPayment && finalizedPayment.amount || razorpayOrder && razorpayOrder.amount || 0),
        currency: cleanText(finalizedPayment && finalizedPayment.currency || razorpayOrder && razorpayOrder.currency || "INR"),
        status: cleanText(finalizedPayment && finalizedPayment.status),
        method: cleanText(finalizedPayment && finalizedPayment.method) || "Razorpay",
        email: cleanText(finalizedPayment && finalizedPayment.email),
        contact: cleanText(finalizedPayment && finalizedPayment.contact),
        captured_at: Number(finalizedPayment && finalizedPayment.created_at)
            ? new Date(Number(finalizedPayment.created_at) * 1000).toISOString()
            : "",
        notes: razorpayOrder && razorpayOrder.notes ? razorpayOrder.notes : {}
    });
}));

router.post("/create-order", requirePaymentConfigured, requireAuthenticatedUser, asyncHandler(async function (req, res) {
    const designId = cleanText(req.body && req.body.design_id);
    if (!designId) {
        throw createHttpError(400, "Design ID is required.");
    }

    const design = await getDesignById(designId);
    if (!design) {
        throw createHttpError(404, "Design not found.");
    }

    if (!isPaidDesign(design)) {
        throw createHttpError(400, "This design does not require payment.");
    }

    const existingPurchase = await findExistingPurchase(req.authUser, design.id);
    if (existingPurchase) {
        return res.json({
            success: true,
            alreadyPurchased: true,
            design_id: design.id,
            download_url: `/download/${encodeURIComponent(design.id)}`
        });
    }

    const razorpay = getRazorpayClient();
    const order = await razorpay.orders.create({
        amount: design.amount_in_paise,
        currency: "INR",
        receipt: buildReceipt(design.id),
        notes: {
            design_id: String(design.id),
            user_id: req.authUser.id
        }
    });

    res.json({
        success: true,
        alreadyPurchased: false,
        key: config.razorpay.keyId,
        order_id: cleanText(order.id),
        amount: Number(order.amount || 0),
        currency: cleanText(order.currency) || "INR",
        design_id: design.id,
        design_title: design.title || "AJartivo Design"
    });
}));

router.post("/create-premium-order", requirePaymentConfigured, requireAuthenticatedUser, asyncHandler(async function (req, res) {
    const userProfile = await ensureUserProfile(req.authUser);
    const selectedPlan = await resolvePremiumPlan(req.body && req.body.plan_id);
    const currentPlanId = cleanText(userProfile.active_plan_id || userProfile.current_plan_id);
    const isSameActivePlan = userProfile.premium_active === true && currentPlanId === selectedPlan.id;
    const isUpgrade = userProfile.premium_active === true && !isSameActivePlan;

    if (isSameActivePlan) {
        return res.json({
            success: true,
            alreadyPremium: true,
            premium_expiry: cleanText(userProfile.premium_expiry),
            amount: Math.round(selectedPlan.amountInRupees * 100),
            plan_id: selectedPlan.id,
            plan_name: selectedPlan.name,
            duration_days: selectedPlan.durationDays
        });
    }

    const razorpay = getRazorpayClient();
    const amountInPaise = Math.round(selectedPlan.amountInRupees * 100);
    const order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: "INR",
        receipt: buildPremiumReceipt(req.authUser.id, selectedPlan.id),
        notes: {
            purchase_type: "premium_subscription",
            user_id: req.authUser.id,
            plan_id: selectedPlan.id,
            duration_days: String(selectedPlan.durationDays)
        }
    });

    res.json({
        success: true,
        alreadyPremium: false,
        is_upgrade: isUpgrade,
        key: config.razorpay.keyId,
        order_id: cleanText(order.id),
        amount: Number(order.amount || 0),
        currency: cleanText(order.currency) || "INR",
        plan_id: selectedPlan.id,
        plan_name: selectedPlan.name,
        duration_days: selectedPlan.durationDays
    });
}));

router.post("/verify-payment", requirePaymentConfigured, requireAuthenticatedUser, asyncHandler(async function (req, res) {
    const designId = cleanText(req.body && req.body.design_id);
    const orderId = cleanText(req.body && req.body.razorpay_order_id);
    const paymentId = cleanText(req.body && req.body.razorpay_payment_id);
    const signature = cleanText(req.body && req.body.razorpay_signature);

    if (!designId || !orderId || !paymentId || !signature) {
        throw createHttpError(400, "Missing required payment fields.");
    }

    const design = await getDesignById(designId);
    if (!design) {
        throw createHttpError(404, "Design not found.");
    }

    if (!isPaidDesign(design)) {
        throw createHttpError(400, "This design does not require payment.");
    }

    verifySignature(orderId, paymentId, signature);

    const razorpay = getRazorpayClient();
    const [razorpayOrder, razorpayPayment] = await Promise.all([
        razorpay.orders.fetch(orderId),
        razorpay.payments.fetch(paymentId)
    ]);

    if (!razorpayOrder || !razorpayPayment) {
        throw createHttpError(400, "Unable to verify payment details.");
    }

    if (cleanText(razorpayPayment.order_id) !== orderId) {
        throw createHttpError(400, "Payment order mismatch.");
    }

    if (Number(razorpayOrder.amount || 0) !== design.amount_in_paise) {
        throw createHttpError(400, "Order amount mismatch.");
    }

    if (Number(razorpayPayment.amount || 0) !== design.amount_in_paise ||
        cleanText(razorpayPayment.currency).toUpperCase() !== "INR") {
        throw createHttpError(400, "Payment amount or currency mismatch.");
    }

    if (cleanText(razorpayOrder.notes && razorpayOrder.notes.design_id) !== String(design.id)) {
        throw createHttpError(400, "Design mismatch detected.");
    }

    if (cleanText(razorpayOrder.notes && razorpayOrder.notes.user_id) !== req.authUser.id) {
        throw createHttpError(403, "Authenticated user does not match this order.");
    }

    const finalizedPayment = await capturePaymentIfNeeded(razorpay, razorpayPayment, design.amount_in_paise);
    if (!isSuccessfulPayment(finalizedPayment)) {
        throw createHttpError(400, "Payment is not successful.");
    }

    const existingPurchase = await findExistingPurchase(req.authUser, design.id);
    if (existingPurchase) {
        return res.json({
            success: true,
            alreadyPurchased: true,
            payment_id: cleanText(existingPurchase.payment_id || finalizedPayment.id),
            order_id: cleanText(existingPurchase.order_id || orderId),
            download_url: `/download/${encodeURIComponent(design.id)}`
        });
    }

    const purchaseRecord = await savePurchaseRecord({
        authUser: req.authUser,
        design: design,
        payment: finalizedPayment,
        orderId: cleanText(razorpayOrder.id)
    });

    const paymentRecord = await savePaymentRecord({
        authUser: req.authUser,
        design: design,
        payment: finalizedPayment,
        orderId: cleanText(razorpayOrder.id),
        quantity: 1
    });

    res.json({
        success: true,
        alreadyPurchased: false,
        payment_id: cleanText(finalizedPayment.id),
        order_id: cleanText(razorpayOrder.id),
        amount: Number(finalizedPayment.amount || 0),
        purchase_id: cleanText(purchaseRecord && purchaseRecord.id),
        payment_record_id: cleanText(paymentRecord && paymentRecord.id),
        download_url: `/download/${encodeURIComponent(design.id)}`
    });
}));

router.post("/verify-premium-payment", requirePaymentConfigured, requireAuthenticatedUser, asyncHandler(async function (req, res) {
    const orderId = cleanText(req.body && req.body.razorpay_order_id);
    const paymentId = cleanText(req.body && req.body.razorpay_payment_id);
    const signature = cleanText(req.body && req.body.razorpay_signature);

    if (!orderId || !paymentId || !signature) {
        throw createHttpError(400, "Missing required premium payment fields.");
    }

    verifySignature(orderId, paymentId, signature);

    const razorpay = getRazorpayClient();
    const [razorpayOrder, razorpayPayment] = await Promise.all([
        razorpay.orders.fetch(orderId),
        razorpay.payments.fetch(paymentId)
    ]);

    if (!razorpayOrder || !razorpayPayment) {
        throw createHttpError(400, "Unable to verify premium payment details.");
    }

    if (cleanText(razorpayPayment.order_id) !== orderId) {
        throw createHttpError(400, "Payment order mismatch.");
    }

    if (cleanText(razorpayOrder.notes && razorpayOrder.notes.purchase_type) !== "premium_subscription") {
        throw createHttpError(400, "Invalid premium subscription order.");
    }

    if (cleanText(razorpayOrder.notes && razorpayOrder.notes.user_id) !== req.authUser.id) {
        throw createHttpError(403, "Authenticated user does not match this premium order.");
    }

    const selectedPlan = await resolvePremiumPlan(razorpayOrder.notes && razorpayOrder.notes.plan_id);
    const expectedAmount = Math.round(selectedPlan.amountInRupees * 100);
    if (Number(razorpayOrder.amount || 0) !== expectedAmount) {
        throw createHttpError(400, "Premium order amount mismatch.");
    }

    if (Number(razorpayOrder.amount || 0) !== expectedAmount ||
        Number(razorpayPayment.amount || 0) !== expectedAmount ||
        cleanText(razorpayPayment.currency).toUpperCase() !== "INR") {
        throw createHttpError(400, "Premium payment amount or currency mismatch.");
    }

    const finalizedPayment = await capturePaymentIfNeeded(razorpay, razorpayPayment, expectedAmount);
    if (!isSuccessfulPayment(finalizedPayment)) {
        throw createHttpError(400, "Premium payment is not successful.");
    }

    const updatedProfile = await activatePremiumMembership(req.authUser, selectedPlan, {
        paymentId: cleanText(finalizedPayment.id),
        orderId: cleanText(razorpayOrder.id),
        metadata: {
            purchase_type: "premium_subscription"
        }
    });

    const premiumPaymentRecord = await savePaymentRecord({
        authUser: req.authUser,
        design: {
            id: "premium_subscription",
            title: selectedPlan.name
        },
        payment: finalizedPayment,
        orderId: cleanText(razorpayOrder.id),
        quantity: 1
    });

    res.json({
        success: true,
        payment_id: cleanText(finalizedPayment.id),
        order_id: cleanText(razorpayOrder.id),
        plan_id: selectedPlan.id,
        plan_name: selectedPlan.name,
        payment_record_id: cleanText(premiumPaymentRecord && premiumPaymentRecord.id),
        premium_expiry: cleanText(updatedProfile.premium_expiry),
        account: {
            role: cleanText(updatedProfile.role),
            is_banned: updatedProfile.is_banned === true,
            is_premium: updatedProfile.is_premium,
            premium_active: updatedProfile.premium_active,
            active_plan_id: cleanText(updatedProfile.active_plan_id),
            active_plan_name: cleanText(updatedProfile.active_plan_name),
            monthly_download_limit: Number(updatedProfile.monthly_download_limit || 0),
            downloads_used_month: Number(updatedProfile.downloads_used_month || 0),
            downloads_remaining_month: Number(updatedProfile.downloads_remaining_month || 0),
            source_access: cleanText(updatedProfile.source_access),
            library_access_percent: Number(updatedProfile.library_access_percent || 0),
            daily_ai_limit: Number(updatedProfile.daily_ai_limit || 0),
            ai_generations_used_today: Number(updatedProfile.ai_generations_used_today || 0),
            ai_remaining_today: Number(updatedProfile.ai_remaining_today || 0),
            tools_access: updatedProfile.tools_access || {},
            print_layout_limit: cleanText(updatedProfile.print_layout_limit),
            free_download_limit: Number(updatedProfile.free_download_limit || 0),
            free_download_count: Number(updatedProfile.free_download_count || 0),
            free_download_remaining: Number(updatedProfile.free_download_remaining || 0),
            premium_download_limit: Number(updatedProfile.weekly_premium_download_limit || updatedProfile.monthly_download_limit || 0),
            weekly_premium_download_count: Number(updatedProfile.weekly_premium_download_count || 0),
            weekly_premium_remaining: Number(updatedProfile.weekly_premium_remaining || 0),
            weekly_reset_date: cleanText(updatedProfile.weekly_reset_date)
        }
    });
}));

function getRazorpayClient() {
    return new Razorpay({
        key_id: config.razorpay.keyId,
        key_secret: config.razorpay.keySecret
    });
}

function verifySignature(orderId, paymentId, signature) {
    const expectedSignature = crypto
        .createHmac("sha256", config.razorpay.keySecret)
        .update(`${orderId}|${paymentId}`)
        .digest("hex");

    if (!safeCompare(expectedSignature, signature)) {
        throw createHttpError(400, "Invalid payment signature.");
    }
}

async function capturePaymentIfNeeded(razorpay, payment, amountInPaise) {
    const status = cleanText(payment && payment.status).toLowerCase();
    if (status === "captured") {
        return payment;
    }

    if (status !== "authorized") {
        return payment;
    }

    return razorpay.payments.capture(
        cleanText(payment.id),
        Number(amountInPaise),
        cleanText(payment.currency || "INR")
    );
}

function isSuccessfulPayment(payment) {
    return cleanText(payment && payment.status).toLowerCase() === "captured";
}

function safeCompare(expected, actual) {
    const left = Buffer.from(cleanText(expected), "utf8");
    const right = Buffer.from(cleanText(actual), "utf8");

    if (!left.length || left.length !== right.length) {
        return false;
    }

    return crypto.timingSafeEqual(left, right);
}

function buildReceipt(designId) {
    return `aj_${cleanText(designId)}_${Date.now()}`.slice(0, 40);
}

function buildTestReceipt() {
    return `aj_test_${Date.now()}`.slice(0, 40);
}

function buildPremiumReceipt(userId, planId) {
    return `aj_premium_${cleanText(planId || "plan")}_${cleanText(userId)}_${Date.now()}`.slice(0, 40);
}

async function resolvePremiumPlan(planId) {
    const normalizedPlanId = cleanText(planId);
    const plans = await listPlans();
    const selectedPlan = normalizedPlanId
        ? plans.find(function (plan) {
            return cleanText(plan.plan_id || plan.id) === normalizedPlanId;
        })
        : plans[0];

    if (normalizedPlanId && !selectedPlan) {
        throw createHttpError(400, "Selected premium plan was not found.");
    }

    if (selectedPlan) {
        return {
            plan_id: cleanText(selectedPlan.plan_id || selectedPlan.id),
            id: cleanText(selectedPlan.plan_id || selectedPlan.id),
            name: cleanText(selectedPlan.name),
            amountInRupees: Number(selectedPlan.price || 0) || config.premiumPlan.amountInRupees,
            duration_days: Number(selectedPlan.duration_days || 0) || config.limits.premiumDurationDays,
            durationDays: Number(selectedPlan.duration_days || 0) || config.limits.premiumDurationDays,
            premium_download_limit: Number(selectedPlan.monthly_download_limit || selectedPlan.premium_download_limit || 0),
            monthly_download_limit: Number(selectedPlan.monthly_download_limit || selectedPlan.premium_download_limit || 0),
            monthlyDownloadLimit: Number(selectedPlan.monthly_download_limit || selectedPlan.premium_download_limit || 0),
            daily_ai_limit: Number(selectedPlan.daily_ai_limit || 0),
            dailyAiLimit: Number(selectedPlan.daily_ai_limit || 0),
            source_access: cleanText(selectedPlan.source_access),
            sourceAccess: cleanText(selectedPlan.source_access),
            library_access_percent: Number(selectedPlan.library_access_percent || 0) || 0,
            libraryAccessPercent: Number(selectedPlan.library_access_percent || 0) || 0,
            print_layout_limit: cleanText(selectedPlan.print_layout_limit),
            printLayoutLimit: cleanText(selectedPlan.print_layout_limit),
            toolsAccess: selectedPlan.tools_access || {}
        };
    }

    return {
        plan_id: "starter_149_15d",
        id: "starter_149_15d",
        name: config.premiumPlan.name,
        amountInRupees: config.premiumPlan.amountInRupees,
        duration_days: config.limits.premiumDurationDays,
        durationDays: config.limits.premiumDurationDays,
        premium_download_limit: 10,
        monthly_download_limit: 10,
        monthlyDownloadLimit: 10,
        daily_ai_limit: 2,
        dailyAiLimit: 2,
        source_access: "none",
        sourceAccess: "none",
        library_access_percent: 10,
        libraryAccessPercent: 10,
        print_layout_limit: "very_limited",
        printLayoutLimit: "very_limited",
        toolsAccess: {}
    };
}

module.exports = router;
