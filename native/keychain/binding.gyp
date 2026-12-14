{
  "targets": [{
    "target_name": "argus_keychain",
    "sources": ["src/keychain.mm"],
    "include_dirs": [
      "<!@(node -p \"require('node-addon-api').include\")"
    ],
    "defines": ["NAPI_DISABLE_CPP_EXCEPTIONS"],
    "xcode_settings": {
      "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
      "CLANG_ENABLE_OBJC_ARC": "YES",
      "GCC_ENABLE_CPP_EXCEPTIONS": "NO",
      "MACOSX_DEPLOYMENT_TARGET": "13.0"
    },
    "link_settings": {
      "libraries": [
        "$(SDKROOT)/System/Library/Frameworks/Security.framework",
        "$(SDKROOT)/System/Library/Frameworks/Foundation.framework"
      ]
    }
  }]
}
