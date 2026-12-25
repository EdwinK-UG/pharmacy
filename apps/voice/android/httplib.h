#pragma once
// Stands in for cpp-httplib when ../main.cpp is built into the phone app. The same routes answer the
// same calls, but they are handed over inside the app: there is no port for another app to reach.
#include <condition_variable>
#include <functional>
#include <map>
#include <mutex>
#include <regex>
#include <string>
#include <utility>
#include <vector>

namespace httplib {
using Headers = std::map<std::string, std::string>;

struct Request {
    std::string method, path, body;
    Headers headers;
    std::string get_header_value(const std::string & name) const {
        const auto found = headers.find(name);
        return found == headers.end() ? "" : found->second;
    }
};

struct Response {
    int status = 200;
    std::string body;
    Headers headers;
    void set_header(const std::string & name, const std::string & value) { headers[name] = value; }
    void set_content(const std::string & text, const std::string &) { body = text; }
};

class Server {
public:
    enum class HandlerResponse { Handled, Unhandled };
    using Handler = std::function<void(const Request &, Response &)>;

    void set_payload_max_length(size_t bytes) { largest = bytes; }
    void set_pre_routing_handler(std::function<HandlerResponse(const Request &, Response &)> handler) {
        before = std::move(handler);
    }
    void Get(const std::string & path, Handler handler) { add("GET", path, std::move(handler)); }
    void Post(const std::string & path, Handler handler) { add("POST", path, std::move(handler)); }

    // The routes refer to variables of main(), so main() must stay in here for as long as the
    // process lives.
    bool listen(const char *, int) {
        std::unique_lock<std::mutex> lock(gate);
        running = this;
        ready.notify_all();
        ready.wait(lock, [] { return false; });
        return true;
    }

    static Response ask(const Request & request) {
        Server * server;
        {
            std::unique_lock<std::mutex> lock(gate);
            ready.wait(lock, [] { return running != nullptr; });
            server = running;
        }
        return server->answer(request);
    }

private:
    struct Route {
        std::string method;
        std::regex path;
        Handler handler;
    };
    void add(const char * method, const std::string & path, Handler handler) {
        routes.push_back({ method, std::regex(path), std::move(handler) });
    }
    Response answer(const Request & request) const {
        Response response;
        if (request.body.size() > largest) {
            response.status = 413;
            return response;
        }
        if (before && before(request, response) == HandlerResponse::Handled) return response;
        for (const auto & route : routes) {
            if (route.method != request.method || !std::regex_match(request.path, route.path)) continue;
            try {
                route.handler(request, response);
            } catch (const std::exception &) {
                response = Response();
                response.status = 500;
            }
            return response;
        }
        response.status = 404;
        return response;
    }

    size_t largest = 0;
    std::function<HandlerResponse(const Request &, Response &)> before;
    std::vector<Route> routes;
    static inline std::mutex gate;
    static inline std::condition_variable ready;
    static inline Server * running = nullptr;
};
}
