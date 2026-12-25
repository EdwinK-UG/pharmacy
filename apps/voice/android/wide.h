#pragma once
// The speech model keeps most of its numbers in 5 bits, which a phone's processor is slow to unpack. So
// they go into 8 bits while the model loads, as ../pack.mjs does for Windows. Every number stays exactly
// the same (check.cpp compares them all). The app does not get bigger, but the engine needs about 90 MB
// more memory. On GitHub's ARM server a reading took 1.2 seconds instead of 1.7, and with the library for
// newer processors, which also have quicker code for 8 bits, 0.4 instead of 1.2.
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <string>
#include <utility>
#include <vector>

// 32 numbers in both formats: a 2-byte scale, and then
// 5 bits: the highest bit of each number (4 bytes), and the other four bits (16 bytes);
// 8 bits: the numbers themselves (32 bytes).
constexpr size_t NARROW_BLOCK = 22, WIDE_BLOCK = 34;

inline void widen(const uint8_t * from, uint8_t * to, size_t blocks) {
    // A number is its 5 bits minus 16: the four low bits as they are when the highest one is set, and
    // otherwise 16 less, which is 0xF0 in front of them. This has that for eight numbers at once.
    static const auto front = [] {
        std::array<uint64_t, 256> all{};
        for (int bits = 0; bits < 256; ++bits)
            for (int k = 0; k < 8; ++k)
                if (!(bits >> k & 1)) all[size_t(bits)] |= uint64_t(0xF0) << (8 * k);
        return all;
    }();
    for (; blocks; --blocks, from += NARROW_BLOCK, to += WIDE_BLOCK) {
        memcpy(to, from, 2);
        for (int part = 0; part < 4; ++part) {
            uint64_t eight;
            memcpy(&eight, from + 6 + 8 * (part % 2), 8);
            eight = (part < 2 ? eight : eight >> 4) & 0x0F0F0F0F0F0F0F0Full;
            eight |= front[from[2 + part]];
            memcpy(to + 2 + 8 * part, &eight, 8);
        }
    }
}

// Reads a model file in 5 bits as if it were the same one in 8 bits, from beginning to end.
class WideModel {
public:
    // Fills the buffer, or gives back fewer bytes at the end of the file.
    using Source = std::function<size_t(void *, size_t)>;
    explicit WideModel(Source from) : source(std::move(from)), room(4096 * NARROW_BLOCK) {}

    size_t read(void * to, size_t size) {
        const auto out = static_cast<uint8_t *>(to);
        size_t done = 0;
        while (done < size && !wrong && !end) {
            if (used < head.size()) {
                const auto n = std::min(size - done, head.size() - used);
                memcpy(out + done, &head[used], n);
                used += n;
                done += n;
            } else if (plain) {
                const auto n = std::min(size - done, plain);
                if (source(out + done, n) != n) wrong = true;
                plain -= n;
                done += n;
            } else if (blocks) {
                // whisper.cpp asks for all numbers of a part at once, so for whole blocks.
                const auto n = std::min({ (size - done) / WIDE_BLOCK, blocks, room.size() / NARROW_BLOCK });
                if (!n || source(room.data(), n * NARROW_BLOCK) != n * NARROW_BLOCK) {
                    wrong = true;
                    break;
                }
                widen(room.data(), out + done, n);
                blocks -= n;
                done += n * WIDE_BLOCK;
            } else {
                next();
            }
        }
        return done;
    }
    bool ended() const { return end || wrong; }
    // Everything was there and had the known form.
    bool whole() const { return end && !wrong; }

private:
    void copy(size_t bytes) {
        if (wrong || bytes > 1000000) {
            wrong = true;
            return;
        }
        const auto at = head.size();
        head.resize(at + bytes);
        if (source(head.data() + at, bytes) != bytes) wrong = true;
    }
    int32_t number() {
        copy(4);
        int32_t value = 0;
        if (!wrong) memcpy(&value, head.data() + head.size() - 4, 4);
        return value;
    }
    void change(size_t at, int32_t from, int32_t to) {
        if (wrong || memcmp(head.data() + at, &from, 4)) wrong = true;
        else memcpy(head.data() + at, &to, 4);
    }

    // The next piece that is not numbers: all before the first part of the model, or the name of a part.
    void next() {
        head.clear();
        used = 0;
        if (!begun) {
            begun = true;
            copy(48);
            change(44, 2008, 2007); // "mostly 5 bits" and "mostly 8 bits", format version 2
            const int64_t rows = number(), columns = number();
            if (rows < 0 || columns < 0 || rows > 1000 || columns > 1000) wrong = true;
            copy(size_t(rows * columns * 4));
            for (int32_t words = number(); words > 0 && !wrong; --words) copy(size_t(uint32_t(number())));
            return;
        }
        head.resize(4);
        const auto got = source(head.data(), 4);
        if (!got) {
            head.clear();
            end = true;
            return;
        }
        int32_t dimensions = 0;
        memcpy(&dimensions, head.data(), 4);
        if (got != 4 || dimensions < 0 || dimensions > 4) wrong = true;
        const auto name = number(), type = number();
        uint64_t count = 1;
        for (int i = 0; i < dimensions && !wrong; ++i) {
            const auto size = number();
            if (size < 1 || (count *= uint64_t(size)) > 1000000000) wrong = true;
        }
        copy(size_t(uint32_t(name)));
        if (type == 0) plain = size_t(count * 4);
        else if (type == 1) plain = size_t(count * 2);
        else if (type == 6 && count % 32 == 0) {
            blocks = size_t(count / 32);
            change(8, 6, 8);
        } else wrong = true;
    }

    Source source;
    std::vector<uint8_t> room, head;
    size_t used = 0, plain = 0, blocks = 0;
    bool begun = false, end = false, wrong = false;
};

// Whether a phone has room for it, from the text of /proc/meminfo: sold with 4 GB or more, and enough
// of it free now. One sold with 3 GB shows at most 3,145,728 kB, and one with 4 GB a little below
// 4,000,000.
inline bool room_for_wide(const std::string & meminfo) {
    const auto kilobytes = [&](const char * name) {
        const auto at = meminfo.find(name);
        return at == std::string::npos ? 0 : std::strtoll(meminfo.c_str() + at + strlen(name), nullptr, 10);
    };
    return kilobytes("MemTotal:") >= 3300000 && kilobytes("MemAvailable:") >= 800000;
}
