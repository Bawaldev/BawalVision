#pragma once

#include <crow_all.h>

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <mutex>
#include <string>
#include <unordered_map>

namespace bawal::backend {

/**
 * Global Crow middleware: per-client-IP token bucket.
 * Env: BAWAL_RATE_LIMIT_RPS (default 120), BAWAL_RATE_LIMIT_BURST (default 240).
 * Set BAWAL_RATE_LIMIT_RPS=0 to disable (e.g. CI load tests).
 */
class RateLimitMiddleware {
public:
    struct context {};

    RateLimitMiddleware() {
        if (const char* raw = std::getenv("BAWAL_RATE_LIMIT_RPS")) {
            char* end = nullptr;
            const double value = std::strtod(raw, &end);
            if (end != raw) {
                rate_ = std::max(0.0, value);
            }
        }
        if (const char* raw = std::getenv("BAWAL_RATE_LIMIT_BURST")) {
            char* end = nullptr;
            const double value = std::strtod(raw, &end);
            if (end != raw) {
                burst_ = std::max(1.0, value);
            }
        }
        if (burst_ < rate_) {
            burst_ = rate_;
        }
    }

    void before_handle(crow::request& req, crow::response& res, context&) {
        if (rate_ <= 0.0) {
            return;
        }

        std::string ip = req.remote_ip_address;
        if (ip.rfind("::ffff:", 0) == 0) {
            ip = ip.substr(7);
        }
        if (ip.empty()) {
            ip = "unknown";
        }

        const auto now = std::chrono::steady_clock::now();
        bool allowed = true;
        double retry_after = 0.0;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            Bucket& bucket = buckets_[ip];
            if (bucket.last.time_since_epoch().count() == 0) {
                bucket.tokens = burst_;
                bucket.last = now;
            }
            const double elapsed =
                std::chrono::duration<double>(now - bucket.last).count();
            bucket.last = now;
            bucket.tokens = std::min(burst_, bucket.tokens + elapsed * rate_);
            if (bucket.tokens >= 1.0) {
                bucket.tokens -= 1.0;
            } else {
                allowed = false;
                retry_after = (1.0 - bucket.tokens) / rate_;
            }

            if (buckets_.size() > 8192) {
                for (auto it = buckets_.begin(); it != buckets_.end();) {
                    if (std::chrono::duration<double>(now - it->second.last).count() > 60.0) {
                        it = buckets_.erase(it);
                    } else {
                        ++it;
                    }
                }
            }
        }

        if (!allowed) {
            res.code = 429;
            res.set_header("Content-Type", "application/json");
            res.set_header("Retry-After",
                           std::to_string(std::max(1, static_cast<int>(retry_after + 0.999))));
            res.body = "{\"error\":\"rate limit exceeded\"}";
            res.end();
        }
    }

    void after_handle(crow::request&, crow::response&, context&) {}

private:
    struct Bucket {
        double tokens{0.0};
        std::chrono::steady_clock::time_point last{};
    };

    double rate_{120.0};
    double burst_{240.0};
    std::mutex mutex_;
    std::unordered_map<std::string, Bucket> buckets_;
};

} // namespace bawal::backend
