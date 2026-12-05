import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var app: AppViewController?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let app = AppViewController()
        let window = UIWindow(windowScene: scene)
        window.backgroundColor = AppViewController.background
        window.rootViewController = app
        window.makeKeyAndVisible()
        self.window = window
        self.app = app
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        app?.didEnterBackground()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        app?.willEnterForeground()
    }
}
