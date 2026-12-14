// N-API bridge to the macOS login Keychain for Argus data-source secrets.
// Four synchronous calls, strings in and out:
//   get(service, account)        -> string | null   (null when absent)
//   has(service, account)        -> boolean         (presence only, no data)
//   set(service, account, value) -> undefined       (update, else add)
//   remove(service, account)     -> boolean         (false when absent)
// Items are kSecClassGenericPassword keyed by kSecAttrService +
// kSecAttrAccount, values stored as UTF-8 data. No custom ACL: the default
// ACL trusts the creating app (Argus), which is the point.
// Failures throw a JS Error carrying the OSStatus. Values are never logged
// and never included in error messages.

#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <napi.h>
#include <string>

namespace {

// Throws a JS Error "Keychain <op> failed (OSStatus N): <system text>".
void ThrowStatus(Napi::Env env, const char* op, OSStatus status) {
  std::string msg = std::string("Keychain ") + op + " failed (OSStatus " + std::to_string(status) + ")";
  CFStringRef text = SecCopyErrorMessageString(status, nullptr);
  if (text != nullptr) {
    NSString* s = (__bridge_transfer NSString*)text;
    const char* utf8 = [s UTF8String];
    if (utf8 != nullptr) msg += std::string(": ") + utf8;
  }
  Napi::Error::New(env, msg).ThrowAsJavaScriptException();
}

// Validates that the first `count` arguments are strings. Throws a TypeError
// and returns false otherwise.
bool RequireStrings(const Napi::CallbackInfo& info, size_t count, const char* signature) {
  if (info.Length() < count) {
    Napi::TypeError::New(info.Env(), std::string("expected ") + signature).ThrowAsJavaScriptException();
    return false;
  }
  for (size_t i = 0; i < count; i++) {
    if (!info[i].IsString()) {
      Napi::TypeError::New(info.Env(), std::string("expected ") + signature).ThrowAsJavaScriptException();
      return false;
    }
  }
  return true;
}

NSString* ToNSString(const Napi::Value& v) {
  std::string s = v.As<Napi::String>().Utf8Value();
  return [[NSString alloc] initWithBytes:s.data() length:s.size() encoding:NSUTF8StringEncoding];
}

NSMutableDictionary* BaseQuery(NSString* service, NSString* account) {
  return [@{
    (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecAttrService: service,
    (__bridge id)kSecAttrAccount: account,
  } mutableCopy];
}

Napi::Value Get(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!RequireStrings(info, 2, "get(service: string, account: string)")) return env.Undefined();
  @autoreleasepool {
    NSMutableDictionary* query = BaseQuery(ToNSString(info[0]), ToNSString(info[1]));
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;

    CFTypeRef result = nullptr;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (status == errSecItemNotFound) return env.Null();
    if (status != errSecSuccess) {
      ThrowStatus(env, "get", status);
      return env.Undefined();
    }
    NSData* data = (__bridge_transfer NSData*)result;
    if (data == nil) return env.Null();
    return Napi::String::New(env, static_cast<const char*>(data.bytes), data.length);
  }
}

// Presence check that never reads the secret: attributes only, no
// kSecReturnData, so the item's ACL is never consulted and no "allow access"
// prompt can appear (a prompt per item froze the Electron main thread).
// Authentication UI is set to fail, so anything that would need interaction
// returns an error instead of prompting. A locked login keychain can still
// show the macOS unlock dialog: the legacy file keychain ignores
// kSecUseAuthenticationUIFail.
Napi::Value Has(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!RequireStrings(info, 2, "has(service: string, account: string)")) return env.Undefined();
  @autoreleasepool {
    NSMutableDictionary* query = BaseQuery(ToNSString(info[0]), ToNSString(info[1]));
    query[(__bridge id)kSecReturnAttributes] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    query[(__bridge id)kSecUseAuthenticationUI] = (__bridge id)kSecUseAuthenticationUIFail;
#pragma clang diagnostic pop

    CFTypeRef result = nullptr;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (result != nullptr) CFRelease(result);
    if (status == errSecItemNotFound) return Napi::Boolean::New(env, false);
    if (status != errSecSuccess) {
      ThrowStatus(env, "has", status);
      return env.Undefined();
    }
    return Napi::Boolean::New(env, true);
  }
}

Napi::Value Set(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!RequireStrings(info, 3, "set(service: string, account: string, value: string)")) return env.Undefined();
  @autoreleasepool {
    NSMutableDictionary* query = BaseQuery(ToNSString(info[0]), ToNSString(info[1]));
    std::string value = info[2].As<Napi::String>().Utf8Value();
    NSData* data = [NSData dataWithBytes:value.data() length:value.size()];

    NSDictionary* update = @{ (__bridge id)kSecValueData: data };
    OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
    if (status == errSecItemNotFound) {
      query[(__bridge id)kSecValueData] = data;
      status = SecItemAdd((__bridge CFDictionaryRef)query, nullptr);
      if (status != errSecSuccess) {
        ThrowStatus(env, "add", status);
        return env.Undefined();
      }
      return env.Undefined();
    }
    if (status != errSecSuccess) {
      ThrowStatus(env, "update", status);
      return env.Undefined();
    }
    return env.Undefined();
  }
}

Napi::Value Remove(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (!RequireStrings(info, 2, "remove(service: string, account: string)")) return env.Undefined();
  @autoreleasepool {
    NSMutableDictionary* query = BaseQuery(ToNSString(info[0]), ToNSString(info[1]));
    OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
    if (status == errSecItemNotFound) return Napi::Boolean::New(env, false);
    if (status != errSecSuccess) {
      ThrowStatus(env, "remove", status);
      return env.Undefined();
    }
    return Napi::Boolean::New(env, true);
  }
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("get", Napi::Function::New(env, Get, "get"));
  exports.Set("has", Napi::Function::New(env, Has, "has"));
  exports.Set("set", Napi::Function::New(env, Set, "set"));
  exports.Set("remove", Napi::Function::New(env, Remove, "remove"));
  return exports;
}

}  // namespace

NODE_API_MODULE(argus_vault, Init)
